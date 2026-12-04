// @ts-check
'use strict';

/**
 * Utilidades de caché en memoria con purga por expiración y tope máximo
 * de entradas (evicción FIFO/LRU por orden de inserción en Map).
 */

/**
 * @template K, V
 * @typedef {Object} PruneOptions
 * @property {((value: V, now: number, key: K) => boolean) | null} [isExpired]
 * @property {number} [maxEntries]
 * @property {number} [now]
 */

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {PruneOptions<K, V>} [options]
 * @returns {number}
 */
function pruneMap(map, options = {}) {
    const { isExpired = null, maxEntries = 500, now = Date.now() } = options;
    if (!map || typeof map.entries !== 'function') return 0;
    let removed = 0;

    if (typeof isExpired === 'function') {
        for (const [key, value] of map.entries()) {
            if (isExpired(value, now, key)) {
                map.delete(key);
                removed++;
            }
        }
    }

    const limit = Number(maxEntries);
    if (Number.isFinite(limit) && limit >= 0 && map.size > limit) {
        for (const key of map.keys()) {
            if (map.size <= limit) break;
            map.delete(key);
            removed++;
        }
    }

    return removed;
}

/**
 * @template K, V
 * @param {Map<K, V>} map
 * @param {K} key
 * @param {V} value
 * @param {PruneOptions<K, V>} [options]
 * @returns {V}
 */
function setBounded(map, key, value, options = {}) {
    const { isExpired = null, maxEntries = 500, now = Date.now() } = options;
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    pruneMap(map, { isExpired, maxEntries, now });
    return value;
}

module.exports = {
    pruneMap,
    setBounded
};
