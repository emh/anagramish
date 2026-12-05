// The primary key identifies one game and report. The generation changes at
// UTC midnight for activity, and on Monday for completed-week counts.
export class ActivityCacheBusy extends Error {}

export async function cachedActivity(db, key, generation, ttl, build) {
    const now = Date.now();
    const lookup = db.prepare(`SELECT payload FROM analytics_activity_cache
        WHERE key=? AND generation=? AND expires_at>?`).bind(key, generation, now);
    const cached = await lookup.first();
    if (cached) return JSON.parse(cached.payload);

    const token = crypto.randomUUID();
    const lease = await db.prepare(`INSERT INTO analytics_activity_cache(key,lease_token,lease_until)
        VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET lease_token=excluded.lease_token,lease_until=excluded.lease_until
        WHERE lease_until<=? AND (generation IS NULL OR generation<? OR (generation=? AND expires_at<=?))
        RETURNING key`).bind(key, token, now + 120_000, now, generation, generation, now).first();
    if (!lease) {
        const published = await lookup.first();
        if (published) return JSON.parse(published.payload);
        throw new ActivityCacheBusy();
    }

    try {
        const value = await build();
        const saved = await db.prepare(`UPDATE analytics_activity_cache SET generation=?,expires_at=?,payload=?,
            lease_token=NULL,lease_until=0 WHERE key=? AND lease_token=? RETURNING key`)
            .bind(generation, now + ttl, JSON.stringify(value), key, token).first();
        if (!saved) throw new ActivityCacheBusy();
        return value;
    } catch (error) {
        await db.prepare('UPDATE analytics_activity_cache SET lease_until=0,lease_token=NULL WHERE key=? AND lease_token=?')
            .bind(key, token).run();
        throw error;
    }
}
