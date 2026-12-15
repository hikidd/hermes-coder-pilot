// Deterministic model of the public Coder SDK/Agent init framing. This is NOT a
// Coder server: the caller explicitly chooses a short read to test its effect.
export interface PtyInit { ID: string; Height: number; Width: number; Command: string; Container: string; ContainerUser: string; BackendType: string }
export function initPacket(command: string, id = '11111111-1111-4111-8111-111111111111', height = 30, width = 100, backend = 'buffered'): Buffer {
  // Go encoding/json escapes HTML characters by default, unlike JSON.stringify.
  const json = JSON.stringify({ ID: id, Height: height, Width: width, Command: command, Container: '', ContainerUser: '', BackendType: backend })
    .replaceAll('&', '\\u0026').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  const body = Buffer.from(json), packet = Buffer.alloc(2 + body.length)
  packet.writeUInt16LE(body.length); body.copy(packet, 2); return packet
}
export function readInitOnce(packet: Buffer, bodyReadLimit: number, headerReadLimit = 2): PtyInit | undefined {
  // Mirror two conn.Read calls into zero-filled buffers, without io.ReadFull
  // or checking n, as in the inspected Agent sources. A short read is legal TCP.
  const header = Buffer.alloc(2), headerBytes = Math.min(2, headerReadLimit, packet.length)
  packet.copy(header, 0, 0, headerBytes)
  const body = Buffer.alloc(header.readUInt16LE()), n = Math.min(body.length, bodyReadLimit, packet.length - headerBytes)
  packet.copy(body, 0, headerBytes, headerBytes + n)
  try { return JSON.parse(body.toString('utf8')) as PtyInit } catch { return undefined }
}
