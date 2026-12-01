const encoder = new TextEncoder();
const pattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
async function key(secret) {
    if (!secret || secret.length < 32) throw new Error('Player signing key is missing.');
    return crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC', hash:'SHA-256'}, false, ['sign','verify']);
}
async function sign(payload, secret) {
    const signature = await crypto.subtle.sign('HMAC', await key(secret), encoder.encode(payload));
    return payload + '.' + btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}
async function verified(payload, signature, secret) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
    const bytes = Uint8Array.from(atob(signature.replaceAll('-','+').replaceAll('_','/') + '='), c => c.charCodeAt(0));
    return crypto.subtle.verify('HMAC', await key(secret), bytes, encoder.encode(payload));
}
export async function signPlayer(player, secret, now = Date.now()) {
    return sign(`${player}.${Math.floor(now / 1000) + 31536000}`, secret);
}
export async function verifyPlayer(token, secret, now = Date.now()) {
    if (!token || token.length > 200) return null;
    const [player, expires, signature, extra] = token.split('.');
    if (extra !== undefined || !pattern.test(player) || !/^\d{10}$/.test(expires) || Number(expires) <= now / 1000) return null;
    return await verified(`${player}.${expires}`, signature, secret) ? player : null;
}

export function signGuessToken(player, id, [start, end], hard, secret) {
    return sign(`guess-v1.${player}.${id}.${start}.${end}.${Number(hard)}`, secret);
}
export async function verifyGuessToken(token, player, id, secret) {
    if (!secret || typeof token !== 'string' || token.length > 160) return null;
    const [version, owner, session, start, end, hard, signature, extra] = token.split('.');
    if (version !== 'guess-v1' || owner !== player || session !== id || extra !== undefined ||
        !/^[a-z]{5}$/.test(start) || !/^[a-z]{5}$/.test(end) || !/^[01]$/.test(hard)) return null;
    const payload = token.slice(0, token.lastIndexOf('.'));
    return await verified(payload, signature, secret) ? {pair: [start, end], hard: hard === '1'} : null;
}
