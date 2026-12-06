/** Audio metadata from the bounded prefix of an MPEG-TS segment. */
const AUDIO_TYPES = { 0x0f: 'AAC', 0x11: 'AAC (LATM)', 0x81: 'DD', 0x87: 'DD+', 0x03: 'MP3', 0x04: 'MP3' };
const ADTS_CHANNELS = ['', '1.0', '2.0', '3.0', '4.0', '5.0', '5.1', '7.1'];

function packets(bytes) {
  const out = [];
  const start = bytes.indexOf(0x47);
  for (let i = start; i >= 0 && i + 188 <= bytes.length; i += 188) {
    if (bytes[i] !== 0x47) break;
    const control = (bytes[i + 3] >> 4) & 3;
    if ((bytes[i + 1] & 0x80) || (bytes[i + 3] & 0xc0) || !(control & 1)) continue;
    const offset = i + 4 + (control === 3 ? 1 + bytes[i + 4] : 0);
    if (offset >= i + 188) continue;
    out.push({ pid: ((bytes[i + 1] & 0x1f) << 8) | bytes[i + 2],
      start: !!(bytes[i + 1] & 0x40), payload: bytes.subarray(offset, i + 188) });
  }
  return out;
}

/** Reassemble PSI sections, including pointer bytes and packet boundaries. */
function sections(packets, pid) {
  const out = [];
  let pending = Buffer.alloc(0);
  const append = bytes => {
    pending = Buffer.concat([pending, bytes]);
    while (pending.length >= 3 && pending[0] !== 0xff) {
      const length = 3 + (((pending[1] & 0x0f) << 8) | pending[2]);
      if (length > pending.length) break;
      out.push(pending.subarray(0, length));
      pending = pending.subarray(length);
    }
  };
  for (const packet of packets) {
    if (packet.pid !== pid) continue;
    if (packet.start) {
      const pointer = packet.payload[0];
      if (pointer + 1 > packet.payload.length) { pending = Buffer.alloc(0); continue; }
      if (pending.length) append(packet.payload.subarray(1, 1 + pointer));
      pending = Buffer.alloc(0);
      append(packet.payload.subarray(1 + pointer));
    } else if (pending.length) append(packet.payload);
  }
  return out;
}

function adtsChannels(pes) {
  if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return '';
  // Skip the PES header and its optional timestamps, never scan TS/PSI bytes.
  for (let i = 9 + pes[8]; i + 7 <= pes.length; i++) {
    if (pes[i] !== 0xff || (pes[i + 1] & 0xf6) !== 0xf0 || ((pes[i + 2] >> 2) & 0x0f) > 12) continue;
    const headerLength = pes[i + 1] & 1 ? 7 : 9;
    const frameLength = ((pes[i + 3] & 3) << 11) | (pes[i + 4] << 3) | (pes[i + 5] >> 5);
    if (i + headerLength > pes.length || frameLength < headerLength) continue;
    const config = ((pes[i + 2] & 1) << 2) | (pes[i + 3] >> 6);
    if (ADTS_CHANNELS[config]) return ADTS_CHANNELS[config];
  }
  return '';
}

function tsAudio(bytes) {
  const result = { audioCodec: '', audioChannels: '' };
  const ts = packets(bytes);
  const pat = sections(ts, 0).find(s => s[0] === 0 && s.length >= 12 && (s[5] & 1));
  if (!pat) return result;
  let pmtPid;
  for (let i = 8; i + 4 <= pat.length - 4; i += 4) {
    if (pat.readUInt16BE(i) === 0) continue; // Network PID, not a program.
    pmtPid = ((pat[i + 2] & 0x1f) << 8) | pat[i + 3];
    break;
  }
  const pmt = sections(ts, pmtPid).find(s => s[0] === 2 && s.length >= 16 && (s[5] & 1));
  if (!pmt) return result;
  let audioPid;
  let streamType;
  for (let i = 12 + (((pmt[10] & 0x0f) << 8) | pmt[11]); i + 5 <= pmt.length - 4;) {
    const infoLength = ((pmt[i + 3] & 0x0f) << 8) | pmt[i + 4];
    if (i + 5 + infoLength > pmt.length - 4) break;
    if (AUDIO_TYPES[pmt[i]]) {
      streamType = pmt[i];
      result.audioCodec = AUDIO_TYPES[streamType];
      audioPid = ((pmt[i + 1] & 0x1f) << 8) | pmt[i + 2];
      break;
    }
    i += 5 + infoLength;
  }
  if (streamType !== 0x0f) return result;
  let pes = [];
  for (const packet of ts) {
    if (packet.pid !== audioPid) continue;
    if (packet.start && pes.length) {
      result.audioChannels = adtsChannels(Buffer.concat(pes));
      if (result.audioChannels) return result;
      pes = [];
    }
    if (packet.start || pes.length) pes.push(packet.payload);
  }
  result.audioChannels = adtsChannels(Buffer.concat(pes));
  return result;
}

module.exports = tsAudio;
