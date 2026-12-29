// Off-box check of "sessionMaxAge" against a fake Tuya 3.4 device on 127.0.0.1. Run: node test/session-refresh.js
const net = require('net'), crypto = require('crypto'), assert = require('assert');
const TuyaAccessory = require('../lib/TuyaAccessory');
const KEY = '0123456789abcdef';
const hmac = (d, k) => crypto.createHmac('sha256', k).update(d).digest();
const aes = (d, k, enc) => {
    const c = crypto[enc ? 'createCipheriv' : 'createDecipheriv']('aes-128-ecb', k, null);
    c.setAutoPadding(false);
    return Buffer.concat([c.update(d), c.final()]);
};
const frame = (cmd, body, key) => {
    const pad = 16 - (body.length & 15), e = aes(Buffer.concat([body, Buffer.alloc(pad, pad)]), key, true);
    const b = Buffer.alloc(e.length + 52);
    b.writeUInt32BE(0x55aa, 0); b.writeUInt32BE(cmd, 8); b.writeUInt32BE(e.length + 36, 12);
    e.copy(b, 16); hmac(b.slice(0, e.length + 16), key).copy(b, e.length + 16); b.writeUInt32BE(0xaa55, e.length + 48);
    return b;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// opts: lateData = push a status after our FIN; ignoreFin = never close; refuseAfter = stop listening on first FIN
async function scenario(name, props, opts, run) {
    const st = {conns: 0, open: 0, maxOpen: 0, fins: 0, resets: 0, cmds: [], pings: 0};
    const server = net.createServer({allowHalfOpen: true}, s => {
        st.conns++; st.maxOpen = Math.max(st.maxOpen, ++st.open);
        let key = KEY, remote = crypto.randomBytes(16), local, buf = Buffer.alloc(0);
        s.on('close', () => st.open--);
        s.on('error', () => st.resets++);
        s.on('end', () => {
            st.fins++;
            if (opts.refuseAfter && st.fins === 1) { server.close(); setTimeout(() => server.listen(port, '127.0.0.1'), 2000); }
            if (opts.ignoreFin) return;
            if (opts.lateData) s.write(frame(8, Buffer.from('{"dps":{"1":false}}'), key));
            setTimeout(() => s.end(), 50);
        });
        s.on('data', d => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 16 && buf.length >= 16 + buf.readUInt32BE(12)) {
                const n = 16 + buf.readUInt32BE(12), m = buf.slice(0, n); buf = buf.slice(n);
                const cmd = m.readUInt32BE(8);
                assert(hmac(m.slice(0, n - 36), key).equals(m.slice(n - 36, n - 4)), 'device: bad HMAC');
                let p = aes(m.slice(16, n - 36), key, false); p = p.slice(0, p.length - p[p.length - 1]);
                if (cmd === 3) { local = p; s.write(frame(4, Buffer.concat([remote, hmac(local, KEY)]), KEY)); }
                if (cmd === 5) key = aes(Buffer.from(local.map((x, i) => x ^ remote[i])), KEY, true);
                if (cmd === 9) { st.pings++; s.write(frame(9, Buffer.alloc(0), key)); }
                if (cmd === 16) s.write(frame(16, Buffer.from('{"dps":{"1":true}}'), key));
                if (cmd === 13) { st.cmds.push(p.slice(15).toString()); s.write(frame(8, Buffer.from('{"dps":{"1":true}}'), key)); }
            }
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port, lines = [];
    const log = {info: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), debug() {}};
    const dev = new TuyaAccessory({id: 'x', key: KEY, ip: '127.0.0.1', port, version: '3.4', name: 'Dummy', pingGap: 1, log, connect: false, ...props});
    if (dev.context.sessionMaxAge) dev.context.sessionMaxAge = 3; // below the 60 s floor, only for the test
    dev._connect();
    await run(dev, st, lines);
    console.log(`PASS ${name}: conns=${st.conns} fins=${st.fins} maxOpen=${st.maxOpen} resets=${st.resets}\n     ${lines.join('\n     ')}`);
}
process.on('uncaughtException', e => { console.log('FAIL', e.stack); process.exit(1); });
Promise.all([
    scenario('off by default', {}, {}, async (d, st) => {
        await sleep(10000); assert.equal(d.context.sessionMaxAge, 0); assert.equal(st.conns, 1); assert(d.connected && st.pings > 5);
    }),
    scenario('refreshes, one connection at a time', {sessionMaxAge: 7200}, {}, async (d, st, l) => {
        await sleep(12000); assert(st.conns >= 3 && st.maxOpen === 1 && st.resets === 0);
        assert(l.every(x => x.startsWith('Refreshed session')), 'only refresh lines logged');
        while (!d.connected) await sleep(20);
        assert.equal(d.update({1: true}), true); await sleep(200); assert.equal(st.cmds.length, 1);
    }),
    scenario('late data from the old session is ignored', {sessionMaxAge: 7200}, {lateData: true}, async (d, st) => {
        await sleep(12000); assert(st.conns >= 3); assert.equal(d.state['1'], true);
    }),
    scenario('device never closes its side', {sessionMaxAge: 7200}, {ignoreFin: true}, async (d, st, l) => {
        await sleep(12000); assert(st.conns >= 2); assert(l.some(x => /Refreshed/.test(x)));
    }),
    scenario('reconnect refused: normal retry', {sessionMaxAge: 7200}, {refuseAfter: true}, async (d, st, l) => {
        await sleep(14000); assert(l.some(x => /Socket had a problem/.test(x)) && l.some(x => /Reconnected/.test(x))); assert(st.conns >= 2);
    }),
    scenario('a recent command delays the refresh', {sessionMaxAge: 7200}, {}, async (d, st) => {
        for (let i = 0; i < 9; i++) { await sleep(1000); d.update({1: true}); }
        assert.equal(st.conns, 1); await sleep(7500); assert(st.conns >= 2); assert(st.cmds.length >= 8);
    }),
]).then(() => { console.log('ALL PASS'); process.exit(0); }, e => { console.log('FAIL', e.stack); process.exit(1); });
