// Headless Minecraft Bedrock client with an adjustable-hitbox attack command.
// Usage: node client.js <host> [port] [username] [--offline]
//
// In-client commands (type in the terminal):
//   .hb <scale>      set hitbox scale (1 = unchanged, 2 = twice as big)
//   .reach <blocks>  set max distance from you to the (scaled) hitbox
//   .list            list tracked entities and whether they are in range
//   .attack [target] attack target (runtime id or name); nearest in range if omitted
//   .aim on|off     smoothly turn toward the nearest in-range target (test bot)
//   .aimspeed <deg> max turn per tick in degrees (20 ticks/second)
//   .help            show commands
//   /quit            exit
// Anything else is sent as chat.
//
// NOTE: the server decides whether a hit counts. An enlarged hitbox only changes
// what THIS client chooses to attack; servers with validation/anti-cheat will
// reject or flag it. Use on servers you own or have permission to test on.

const bedrock = require('bedrock-protocol')
const readline = require('readline')

const args = process.argv.slice(2).filter(a => !a.startsWith('--'))
const offline = process.argv.includes('--offline')
const host = args[0]
const port = parseInt(args[1] || '19132', 10)
const username = args[2] || 'BedrockClient'

if (!host) {
  console.error('Usage: node client.js <host> [port] [username] [--offline]')
  process.exit(1)
}

// ---- Settings (edit freely; only the player size is filled in, others are yours to add) ----
const CONFIG = {
  hitboxScale: 1.0,                 // changed at runtime with .hb
  aimSpeed: 10,                     // max degrees turned per tick; change with .aimspeed
  reach: 3.0,                       // PLACEHOLDER: set to the reach your server uses
  eyeOffset: 1.62,                  // ASSUMPTION: player positions in packets are eye-level; verify
  defaultSize: { width: 0.6, height: 1.8 }, // fallback for entity types not listed below
  sizes: {
    'minecraft:player': { width: 0.6, height: 1.8 }
    // add per-type sizes here, e.g. 'minecraft:zombie': { width: ..., height: ... }
  }
}

const self = { runtimeId: null, eye: null }
const entities = new Map() // runtimeId -> { type, name, pos }

const client = bedrock.createClient({
  host, port, username, offline,
  profilesFolder: './auth'
})

// ---- Geometry ----
function feetOf(e) {
  return e.type === 'minecraft:player'
    ? { x: e.pos.x, y: e.pos.y - CONFIG.eyeOffset, z: e.pos.z }
    : { x: e.pos.x, y: e.pos.y, z: e.pos.z }
}

function boxOf(e) {
  const base = CONFIG.sizes[e.type] || CONFIG.defaultSize
  const w = base.width * CONFIG.hitboxScale
  const h = base.height * CONFIG.hitboxScale
  const f = feetOf(e)
  const grow = (h - base.height) / 2 // enlarge around the box centre
  return {
    min: { x: f.x - w / 2, y: f.y - grow, z: f.z - w / 2 },
    max: { x: f.x + w / 2, y: f.y + base.height + grow, z: f.z + w / 2 }
  }
}

function distToBox(p, b) {
  const dx = Math.max(b.min.x - p.x, 0, p.x - b.max.x)
  const dy = Math.max(b.min.y - p.y, 0, p.y - b.max.y)
  const dz = Math.max(b.min.z - p.z, 0, p.z - b.max.z)
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function distanceTo(id) {
  const e = entities.get(id)
  if (!e || !self.eye) return Infinity
  return distToBox(self.eye, boxOf(e))
}

// ---- Entity tracking ----
client.on('start_game', (p) => {
  self.runtimeId = p.runtime_entity_id
  self.eye = { ...p.player_position }
  if (p.rotation) { aim.pitch = p.rotation.x; aim.yaw = p.rotation.z } // assumed layout; verify
})

client.on('add_player', (p) => {
  entities.set(p.runtime_id, { type: 'minecraft:player', name: p.username, pos: { ...p.position } })
})

client.on('add_entity', (p) => {
  entities.set(p.runtime_id, { type: p.entity_type, name: p.entity_type, pos: { ...p.position } })
})

client.on('move_player', (p) => {
  if (p.runtime_id === self.runtimeId) { self.eye = { ...p.position }; return }
  const e = entities.get(p.runtime_id)
  if (e) e.pos = { ...p.position }
})

client.on('move_entity', (p) => {
  const e = entities.get(p.runtime_entity_id)
  if (e && p.position) e.pos = { ...p.position }
})

client.on('move_entity_delta', (p) => {
  const e = entities.get(p.runtime_entity_id)
  if (!e) return
  if (p.x !== undefined) e.pos.x = p.x
  if (p.y !== undefined) e.pos.y = p.y
  if (p.z !== undefined) e.pos.z = p.z
})

client.on('remove_entity', (p) => entities.delete(p.entity_id_self))

// ---- Attack ----
function attack(id) {
  const e = entities.get(id)
  if (!e) return console.log('[hb] unknown target')
  try {
    client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: self.runtimeId })
  } catch (err) { /* animate layout differs between versions; swing is cosmetic */ }
  client.queue('inventory_transaction', {
    transaction: {
      legacy: { legacy_request_id: 0, legacy_transactions: [] },
      transaction_type: 'item_use_on_entity',
      actions: [],
      transaction_data: {
        entity_runtime_id: id,
        transaction_type: 'attack',
        hotbar_slot: 0,
        held_item: { network_id: 0 },
        player_pos: self.eye,
        click_pos: { x: 0, y: 0, z: 0 }
      }
    }
  })
  console.log(`[hb] attacked ${e.name} (id ${id}), dist to scaled box ${distanceTo(id).toFixed(2)}`)
}

function nearestInRange() {
  let best = null, bestD = Infinity
  for (const id of entities.keys()) {
    const d = distanceTo(id)
    if (d <= CONFIG.reach && d < bestD) { best = id; bestD = d }
  }
  return best
}

function findTarget(arg) {
  if (!arg) return nearestInRange()
  const n = Number(arg)
  if (!Number.isNaN(n) && entities.has(BigInt(n))) return BigInt(n)
  if (!Number.isNaN(n) && entities.has(n)) return n
  for (const [id, e] of entities) if (e.name && e.name.toLowerCase() === arg.toLowerCase()) return id
  return null
}

// ---- Aim (smooth turn toward target, no randomisation) ----
const aim = { enabled: false, yaw: 0, pitch: 0, tick: 0n }

function stepToward(cur, want, max) {
  let d = ((want - cur + 540) % 360) - 180 // shortest signed angle
  if (Math.abs(d) <= max) return want
  return cur + Math.sign(d) * max
}

function aimPointOf(e) {
  const base = CONFIG.sizes[e.type] || CONFIG.defaultSize
  const f = feetOf(e)
  return { x: f.x, y: f.y + base.height / 2, z: f.z } // centre of the unscaled body
}

setInterval(() => {
  if (!aim.enabled || !self.eye || self.runtimeId === null) return
  const id = nearestInRange()
  if (id === null) return
  const t = aimPointOf(entities.get(id))
  const dx = t.x - self.eye.x, dy = t.y - self.eye.y, dz = t.z - self.eye.z
  const wantYaw = -Math.atan2(dx, dz) * 180 / Math.PI
  const wantPitch = -Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)) * 180 / Math.PI
  aim.yaw = stepToward(aim.yaw, wantYaw, CONFIG.aimSpeed)
  aim.pitch = stepToward(aim.pitch, wantPitch, CONFIG.aimSpeed)
  aim.tick += 1n
  try {
    client.queue('player_auth_input', {
      pitch: aim.pitch, yaw: aim.yaw, head_yaw: aim.yaw,
      position: self.eye,
      move_vector: { x: 0, z: 0 },
      input_data: {},
      input_mode: 'mouse', play_mode: 'screen', interaction_model: 'classic',
      interact_rotation: { x: aim.pitch, z: aim.yaw },
      tick: aim.tick,
      delta: { x: 0, y: 0, z: 0 },
      analogue_move_vector: { x: 0, z: 0 },
      camera_orientation: { x: 0, y: 0, z: 0 },
      raw_move_vector: { x: 0, z: 0 }
    })
  } catch (err) {
    console.error('[aim] player_auth_input failed (field layout is version-specific):', err.message)
    aim.enabled = false
  }
}, 50)

// ---- Events ----
client.on('join', () => console.log(`[client] connected to ${host}:${port}`))
client.on('spawn', () => console.log('[client] spawned. Type .help for commands.'))
client.on('text', (p) => console.log(`[chat] ${p.source_name ? `<${p.source_name}> ` : ''}${p.message}`))
client.on('disconnect', (p) => { console.log('[client] disconnected:', p.message || p.reason || ''); process.exit(0) })
client.on('kick', (p) => { console.log('[client] kicked:', p.message || ''); process.exit(0) })
client.on('error', (err) => console.error('[client] error:', err.message))

// ---- Terminal input ----
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = line.trim()
  if (!msg) return

  if (msg === '/quit') { client.close(); process.exit(0) }

  if (msg.startsWith('.')) {
    const [cmd, arg] = msg.split(/\s+/)
    switch (cmd) {
      case '.hb':
        if (arg !== undefined && Number(arg) > 0) CONFIG.hitboxScale = Number(arg)
        return console.log(`[hb] hitbox scale = ${CONFIG.hitboxScale}`)
      case '.reach':
        if (arg !== undefined && Number(arg) > 0) CONFIG.reach = Number(arg)
        return console.log(`[hb] reach = ${CONFIG.reach}`)
      case '.aim':
        if (arg === 'on') aim.enabled = true
        if (arg === 'off') aim.enabled = false
        return console.log(`[aim] ${aim.enabled ? 'on' : 'off'}, speed ${CONFIG.aimSpeed} deg/tick`)
      case '.aimspeed':
        if (arg !== undefined && Number(arg) > 0) CONFIG.aimSpeed = Number(arg)
        return console.log(`[aim] speed = ${CONFIG.aimSpeed} deg/tick`)
      case '.list':
        for (const [id, e] of entities) {
          const d = distanceTo(id)
          console.log(`  ${id}  ${e.name}  dist(scaled box)=${d.toFixed(2)}  ${d <= CONFIG.reach ? 'IN RANGE' : ''}`)
        }
        return
      case '.attack': {
        const id = findTarget(arg)
        if (id === null || id === undefined) return console.log('[hb] no target in range')
        return attack(id)
      }
      default:
        return console.log('commands: .hb <scale> | .reach <n> | .aim on|off | .aimspeed <deg> | .list | .attack [target] | /quit')
    }
  }

  client.queue('text', {
    type: 'chat', needs_translation: false, source_name: client.username,
    xuid: '', platform_chat_id: '', filtered_message: '', message: msg
  })
})
