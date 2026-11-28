'use strict';

/**
 * MOTOR 1X2 PURO EN NODE (sin dependencias pesadas, sin Python en runtime)
 * ======================================================================
 * Evaluador exacto del XGBoost multiclass (multi:softprob, 3 clases
 * [Local, Empate, Visita]) guardado en ia/modelos/modelo_1x2_xgb.json.
 * Carga modelo + meta una sola vez en memoria (singleton lazy).
 */

const fs = require('fs');
const path = require('path');

let CACHE = null;

function cargar() {
    if (CACHE) return CACHE;
    const base = path.join(__dirname, '..', 'modelos');
    const model = JSON.parse(fs.readFileSync(path.join(base, 'modelo_1x2_xgb.json'), 'utf8'));
    const meta = JSON.parse(fs.readFileSync(path.join(base, 'modelo_1x2_meta.json'), 'utf8'));
    const features = meta.features;
    const learner = model.learner || {};
    const gb = learner.gradient_booster || {};
    const modelParam = gb.model || {};
    const trees = modelParam.trees || [];
    const treeInfo = modelParam.tree_info || [];
    let baseScore = [0, 0, 0];
    const raw = learner.learner_model_param && learner.learner_model_param.base_score;
    if (typeof raw === 'string') {
        const nums = raw.replace(/[\[\]]/g, '').split(',').map(s => parseFloat(s.trim())).filter(n => Number.isFinite(n));
        if (nums.length >= 3) baseScore = nums.slice(0, 3);
        else if (nums.length === 1) baseScore = [nums[0], nums[0], nums[0]];
    } else if (Array.isArray(raw) && raw.length >= 3) {
        baseScore = raw.slice(0, 3).map(Number);
    }
    CACHE = { features, trees, treeInfo, baseScore };
    return CACHE;
}

function toNum(v) {
    if (v === null || v === undefined || v === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
}

function getField(obs, ...keys) {
    for (const k of keys) {
        if (obs && Object.prototype.hasOwnProperty.call(obs, k) && obs[k] !== undefined && obs[k] !== null) return obs[k];
    }
    // si existe la clave pero es null, tratar como faltante
    for (const k of keys) {
        if (obs && Object.prototype.hasOwnProperty.call(obs, k)) return obs[k];
    }
    return undefined;
}

/**
 * Totales por minuto necesitamos minutos >0; si minuto<=0 o NaN, las tasas quedan NaN
 * para que XGBoost vaya por default_left.
 */
function construirFeatures1X2(obs) {
    const o = obs || {};
    const minuto = toNum(getField(o, 'minuto', 'min'));
    const golesL = toNum(getField(o, 'goles_l', 'golesL'));
    const golesV = toNum(getField(o, 'goles_v', 'golesV'));
    const rojasL = toNum(getField(o, 'rojas_l', 'rojasL'));
    const rojasV = toNum(getField(o, 'rojas_v', 'rojasV'));
    const xgL = toNum(getField(o, 'xg_l', 'xgL'));
    const xgV = toNum(getField(o, 'xg_v', 'xgV'));
    const xgotL = toNum(getField(o, 'xgot_l', 'xgotL'));
    const xgotV = toNum(getField(o, 'xgot_v', 'xgotV'));
    const sotL = toNum(getField(o, 'sot_l', 'sotL'));
    const sotV = toNum(getField(o, 'sot_v', 'sotV'));
    const tirosL = toNum(getField(o, 'tiros_l', 'shots_l', 'shotsL'));
    const tirosV = toNum(getField(o, 'tiros_v', 'shots_v', 'shotsV'));
    let boxL = toNum(getField(o, 'shots_in_box_l', 'box_shots_l', 'shotsInBoxL'));
    let boxV = toNum(getField(o, 'shots_in_box_v', 'box_shots_v', 'shotsInBoxV'));
    if (!Number.isFinite(boxL)) boxL = toNum(getField(o, 'inside_box_l', 'insideBoxL'));
    if (!Number.isFinite(boxV)) boxV = toNum(getField(o, 'inside_box_v', 'insideBoxV'));
    const touchL = toNum(getField(o, 'touches_box_l', 'touchesBoxL'));
    const touchV = toNum(getField(o, 'touches_box_v', 'touchesBoxV'));
    const oppL = toNum(getField(o, 'opp_half_passes_l', 'opp_pass_l', 'oppHalfPassesL'));
    const oppV = toNum(getField(o, 'opp_half_passes_v', 'opp_pass_v', 'oppHalfPassesV'));

    const diffGoles = (!Number.isFinite(golesL) || !Number.isFinite(golesV)) ? NaN : (golesL - golesV);
    const diffRojas = (!Number.isFinite(rojasL) || !Number.isFinite(rojasV)) ? NaN : (rojasL - rojasV);
    const diffXg = (!Number.isFinite(xgL) || !Number.isFinite(xgV)) ? NaN : (xgL - xgV);
    const diffXgot = (!Number.isFinite(xgotL) || !Number.isFinite(xgotV)) ? NaN : (xgotL - xgotV);
    const diffSot = (!Number.isFinite(sotL) || !Number.isFinite(sotV)) ? NaN : (sotL - sotV);
    const diffTiros = (!Number.isFinite(tirosL) || !Number.isFinite(tirosV)) ? NaN : (tirosL - tirosV);
    const diffBox = (!Number.isFinite(boxL) || !Number.isFinite(boxV)) ? NaN : (boxL - boxV);
    const diffTouch = (!Number.isFinite(touchL) || !Number.isFinite(touchV)) ? NaN : (touchL - touchV);
    const diffOpp = (!Number.isFinite(oppL) || !Number.isFinite(oppV)) ? NaN : (oppL - oppV);
    const denomOk = Number.isFinite(minuto) && minuto !== 0;
    const div = (v) => (Number.isFinite(v) && denomOk ? v / minuto : NaN);
    const xgTotal = (!Number.isFinite(xgL) || !Number.isFinite(xgV)) ? NaN : (xgL + xgV);
    const xgotTotal = (!Number.isFinite(xgotL) || !Number.isFinite(xgotV)) ? NaN : (xgotL + xgotV);

    // Orden exacto de modelo_1x2_meta.json
    return [
        minuto,
        golesL, golesV, diffGoles,
        rojasL, rojasV, diffRojas,
        diffXg, diffXgot, diffSot, diffTiros,
        diffBox, diffTouch, diffOpp,
        div(diffXg), div(diffXgot), div(diffBox), div(diffTouch), div(diffOpp),
        div(xgTotal), div(xgotTotal)
    ];
}

function softmax(m) {
    const mx = Math.max(m[0], m[1], m[2]);
    const e0 = Math.exp(m[0] - mx), e1 = Math.exp(m[1] - mx), e2 = Math.exp(m[2] - mx);
    const s = e0 + e1 + e2;
    return [e0 / s, e1 / s, e2 / s];
}

function predecir1X2Puro(obs) {
    const { features, trees, treeInfo, baseScore } = cargar();
    const feats = construirFeatures1X2(obs);
    const margins = [baseScore[0], baseScore[1], baseScore[2]];
    for (let t = 0; t < trees.length; t++) {
        const tree = trees[t];
        const cls = treeInfo[t] !== undefined ? Number(treeInfo[t]) : 0;
        if (!Number.isFinite(cls) || cls < 0 || cls > 2) continue;
        let node = 0;
        let guard = 0;
        while (true) {
            const left = tree.left_children[node];
            if (left === -1 || left === undefined) break;
            const fIdx = tree.split_indices[node];
            const thr = tree.split_conditions[node];
            const fv = feats[fIdx];
            let goLeft;
            if (!Number.isFinite(fv)) {
                goLeft = tree.default_left[node] === 1;
            } else {
                goLeft = Math.fround(fv) < Math.fround(thr);
            }
            node = goLeft ? tree.left_children[node] : tree.right_children[node];
            guard++;
            if (guard > 1000) break;
        }
        margins[cls] += Number(tree.base_weights[node]) || 0;
    }
    const p = softmax(margins);
    return { pLocal: p[0], pEmpate: p[1], pVisita: p[2] };
}

function probsPreSinVig(ph, pd, pa) {
    const oh = 1 / ph, od = 1 / pd, oa = 1 / pa;
    const s = oh + od + oa;
    return [oh / s, od / s, oa / s];
}

function predecir1X2Hibrido(obs) {
    const o = obs || {};
    const puro = predecir1X2Puro(o);
    const pXgb = [puro.pLocal, puro.pEmpate, puro.pVisita];
    const minuto = toNum(getField(o, 'minuto', 'min'));
    const golesL = toNum(getField(o, 'goles_l', 'golesL'));
    const golesV = toNum(getField(o, 'goles_v', 'golesV'));
    const diffGoles = (!Number.isFinite(golesL) || !Number.isFinite(golesV)) ? NaN : Math.abs(golesL - golesV);
    const preH = toNum(getField(o, 'pre_h', 'preH'));
    const preD = toNum(getField(o, 'pre_d', 'preD'));
    const preA = toNum(getField(o, 'pre_a', 'preA'));
    const hayPre = Number.isFinite(preH) && preH > 1 && Number.isFinite(preD) && preD > 1 && Number.isFinite(preA) && preA > 1;
    let w = 0;
    let qPre = null;
    if (hayPre) {
        qPre = probsPreSinVig(preH, preD, preA);
        const minOk = Number.isFinite(minuto) ? minuto : 0;
        w = Math.max(0, (90 - minOk) / 90) * 0.35 * (Number.isFinite(diffGoles) && diffGoles >= 2 ? 0.35 : 1.0);
    }
    let probs;
    if (!qPre || w <= 0) {
        probs = pXgb.slice();
    } else {
        const logs = pXgb.map((p, i) => (1 - w) * Math.log(p) + w * Math.log(qPre[i]));
        probs = softmax(logs);
    }
    const [pLocal, pEmpate, pVisita] = probs;
    const denom = pLocal + pVisita;
    const dnbLocal = denom > 0 ? (pLocal / denom) : NaN;
    const dnbVisita = denom > 0 ? (pVisita / denom) : NaN;
    const dc1X = pLocal + pEmpate;
    const dcX2 = pEmpate + pVisita;

    const liveH = toNum(getField(o, 'live_h', 'liveH'));
    const liveD = toNum(getField(o, 'live_d', 'liveD'));
    const liveA = toNum(getField(o, 'live_a', 'liveA'));
    const hayLive = Number.isFinite(liveH) && liveH > 1 && Number.isFinite(liveD) && liveD > 1 && Number.isFinite(liveA) && liveA > 1;
    let mejorMercado = null, mejorEv = null, mejorCuota = null;
    const evs = [];
    if (hayLive) {
        const cDnbL = liveH * (1 - 1 / liveD);
        const cDnbV = liveA * (1 - 1 / liveD);
        const cands = [
            { mercado: '1', p: pLocal, cuota: liveH },
            { mercado: 'X', p: pEmpate, cuota: liveD },
            { mercado: '2', p: pVisita, cuota: liveA },
            { mercado: 'DNB_L', p: dnbLocal, cuota: cDnbL },
            { mercado: 'DNB_V', p: dnbVisita, cuota: cDnbV }
        ];
        for (const c of cands) {
            if (Number.isFinite(c.p) && Number.isFinite(c.cuota) && c.cuota > 1) {
                evs.push({ mercado: c.mercado, ev: c.p * c.cuota - 1, cuota: c.cuota });
            }
        }
        if (evs.length) {
            evs.sort((a, b) => b.ev - a.ev);
            mejorMercado = evs[0].mercado;
            mejorEv = evs[0].ev;
            mejorCuota = evs[0].cuota;
        }
    }

    return {
        pLocal, pEmpate, pVisita,
        pXgb: { pLocal: pXgb[0], pEmpate: pXgb[1], pVisita: pXgb[2] },
        qPre: qPre ? { qLocal: qPre[0], qEmpate: qPre[1], qVisita: qPre[2] } : null,
        w,
        dnbLocal, dnbVisita, dc1X, dcX2,
        evs,
        mejorMercado, mejorEv, mejorCuota
    };
}

module.exports = { cargar, construirFeatures1X2, predecir1X2Puro, predecir1X2Hibrido };
