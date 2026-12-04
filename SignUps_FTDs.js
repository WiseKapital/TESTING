const SCALEO_BASE_URL = 'https://wisekapital.scaletrk.com';
const GH_OWNER = 'WiseKapital';
const GH_REPO = 'Social-Management-Report';
const GH_BRANCH = 'main';

const FULL_MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
};

// =====================================================================
// UTILIDADES DE FECHA (America/New_York) Y CODIFICACIÓN
// =====================================================================
function getNyDateInfo(customFrom, customTo) {
    const hoyNy = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date()); // "YYYY-MM-DD"

    const targetDate = customTo || hoyNy;
    const [yearStr, monthStr, dayStr] = targetDate.split('-');
    const year = Number(yearStr);
    const monthIndex = Number(monthStr) - 1;
    const dayOfMonth = Number(dayStr);
    const totalDaysInMonth = new Date(year, monthIndex + 1, 0).getDate();

    return {
        year,
        monthIndex,
        monthName: FULL_MONTH_NAMES[monthIndex],
        dayOfMonth,
        totalDaysInMonth,
        fechaInicio: customFrom || `${yearStr}-${monthStr}-01`,
        fechaFin: targetDate
    };
}

function utf8ToB64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

function b64ToUtf8(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
}

function extraerValor(campo) {
    if (campo && typeof campo === 'object') {
        return campo.value == null ? '' : String(campo.value);
    }
    return campo == null ? '' : String(campo);
}

function limpiarSub2(valor) {
    const txt = extraerValor(valor).trim();
    return ['', 'nan', 'None', 'null'].includes(txt) ? null : txt;
}

function detectarPlataforma(sub1) {
    const s = sub1.trim().toLowerCase();
    if (/fb|facebook/i.test(s)) return 'meta';
    if (s === 'ig' || s === 'instagram') return 'instagram';
    if (s === 'x') return 'x';
    if (/tiktok|tt/i.test(s)) return 'tiktok';
    return null;
}

function calcRR(val, dayOfMonth, totalDaysInMonth) {
    const n = Number(val) || 0;
    if (n <= 0 || dayOfMonth <= 0) return 0;
    return Math.round(n * (totalDaysInMonth / dayOfMonth));
}

// =====================================================================
// 1. DESCARGAR CONVERSIONES DE SCALEO (SIN LEADS)
// =====================================================================
async function obtenerConversiones(apiKey, fechaDesde, fechaHasta) {
    const url = `${SCALEO_BASE_URL}/api/v2/network/reports/conversions`;
    const filas = [];
    let page = 1;

    while (true) {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'X-API-Key': apiKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                rangeFrom: fechaDesde,
                rangeTo: fechaHasta,
                columns: 'goal_type,offer,sub_id1,sub_id2,revenue,conversion_status',
                page,
                perPage: 500
            })
        });

        if (!res.ok) {
            throw new Error(`Scaleo API error (${res.status}): ${await res.text()}`);
        }

        const data = await res.json();
        const transacciones = data?.info?.transactions || [];
        if (transacciones.length === 0) break;

        for (const t of transacciones) {
            filas.push({
                sub1: extraerValor(t.sub_id1),
                sub2: limpiarSub2(t.sub_id2),
                goalType: extraerValor(t.goal_type),
                revenue: Number(t.revenue) || 0
            });
        }

        const totalPages = res.headers.get('x-pagination-page-count');
        if (totalPages !== null && page >= Number(totalPages)) break;
        page++;
    }

    return filas;
}

// =====================================================================
// 2. AGRUPAR SIGNUPS Y FTD POR PLATAFORMA + BRAND (INSENSIBLE A MAYÚS.)
// =====================================================================
function agruparScaleo(conversiones) {
    // Mapa por clave "plataforma::brand_en_minusculas"
    const mapa = new Map();

    for (const row of conversiones) {
        if (!row.sub2) continue;
        const platform = detectarPlataforma(row.sub1);
        if (!platform) continue;

        const brandLower = row.sub2.toLowerCase();
        const key = `${platform}::${brandLower}`;

        if (!mapa.has(key)) {
            mapa.set(key, {
                platform,
                brand: row.sub2,
                brandLower,
                signups: 0,
                ftd: 0
            });
        }

        const item = mapa.get(key);

        // SIGN UPS (cpr / reg)
        if (/cpr|reg/i.test(row.goalType)) {
            item.signups += 1;
        }

        // FTD (cpa con revenue > 0)
        if (/cpa/i.test(row.goalType) && row.revenue > 0) {
            item.ftd += 1;
        }
    }

    return mapa;
}

// =====================================================================
// 3. LEER Y ACTUALIZAR YYYY/Month/data.json EN GITHUB
// =====================================================================
async function syncWithGitHub(env, dateInfo, dryRun = false) {
    if (!env.SCALEO_API_KEY) throw new Error('Falta Secret SCALEO_API_KEY en Cloudflare');
    if (!env.GITHUB_TOKEN && !dryRun) throw new Error('Falta Secret GITHUB_TOKEN en Cloudflare');

    const conversiones = await obtenerConversiones(
        env.SCALEO_API_KEY,
        dateInfo.fechaInicio,
        dateInfo.fechaFin
    );

    const scaleoMap = agruparScaleo(conversiones);
    const relPath = `${dateInfo.year}/${dateInfo.monthName}/data.json`;
    const apiUrl = `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${relPath}`;

    const ghHeaders = {
        'Accept': 'application/vnd.github.v3+json',
        'User-Agent': 'WiseKapital-Scaleo-Worker',
        ...(env.GITHUB_TOKEN && { 'Authorization': `Bearer ${env.GITHUB_TOKEN}` })
    };

    // Leer data.json actual desde GitHub
    const getRes = await fetch(`${apiUrl}?ref=${GH_BRANCH}&t=${Date.now()}`, { headers: ghHeaders });
    if (!getRes.ok) {
        throw new Error(`No se pudo leer ${relPath} desde GitHub (${getRes.status})`);
    }

    const fileObj = await getRes.json();
    const sha = fileObj.sha;
    const jsonData = JSON.parse(b64ToUtf8(fileObj.content));

    let hasChanges = false;
    const matched = [];
    const matchedKeys = new Set();

    // Buscar coincidencias en campaigns (ignorando mayúsculas/minúsculas)
    if (Array.isArray(jsonData.campaigns)) {
        for (const camp of jsonData.campaigns) {
            const campPlatform = String(camp.platform || '').trim().toLowerCase();
            const campNameLower = String(camp.name || '').trim().toLowerCase();
            const lookupKey = `${campPlatform}::${campNameLower}`;

            const sc = scaleoMap.get(lookupKey);
            if (!sc) continue;

            matchedKeys.add(lookupKey);

            const newRegMtd = sc.signups;
            const newUsersMtd = sc.ftd;
            const newRegRr = calcRR(newRegMtd, dateInfo.dayOfMonth, dateInfo.totalDaysInMonth);
            const newUsersRr = calcRR(newUsersMtd, dateInfo.dayOfMonth, dateInfo.totalDaysInMonth);
            const newS2p = newRegMtd > 0 ? `${((newUsersMtd / newRegMtd) * 100).toFixed(1)}%` : '0.0%';

            if (
                Number(camp.regMtd || 0) !== newRegMtd ||
                Number(camp.usersMtd || 0) !== newUsersMtd ||
                Number(camp.regRr || 0) !== newRegRr ||
                Number(camp.usersRr || 0) !== newUsersRr ||
                String(camp.s2p || '0.0%') !== newS2p
            ) {
                hasChanges = true;
            }

            camp.regMtd = newRegMtd;
            camp.usersMtd = newUsersMtd;
            camp.regRr = newRegRr;
            camp.usersRr = newUsersRr;
            camp.s2p = newS2p;

            matched.push({
                platform: campPlatform,
                campaign: camp.name,
                signups: newRegMtd,
                ftd: newUsersMtd
            });
        }
    }

    const expectedPeriod = `${dateInfo.monthName} 01-${String(dateInfo.dayOfMonth).padStart(2, '0')}, ${dateInfo.year}`;
    if (jsonData.period !== expectedPeriod) {
        jsonData.period = expectedPeriod;
        hasChanges = true;
    }

    // Marcas de Scaleo que no coincidieron con ninguna campaña del JSON (útil para revisar nombres)
    const unmatchedScaleoBrands = [];
    for (const [k, val] of scaleoMap.entries()) {
        if (!matchedKeys.has(k) && (val.signups > 0 || val.ftd > 0)) {
            unmatchedScaleoBrands.push({
                platform: val.platform,
                brand: val.brand,
                signups: val.signups,
                ftd: val.ftd
            });
        }
    }

    let committed = false;
    if (hasChanges && !dryRun) {
        const putRes = await fetch(apiUrl, {
            method: 'PUT',
            headers: {
                ...ghHeaders,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                message: `Auto-sync Scaleo SignUps & FTDs (${dateInfo.fechaInicio} a ${dateInfo.fechaFin})`,
                content: utf8ToB64(JSON.stringify(jsonData, null, 2)),
                branch: GH_BRANCH,
                sha
            })
        });

        if (!putRes.ok) {
            throw new Error(`Error al guardar ${relPath} en GitHub (${putRes.status}): ${await putRes.text()}`);
        }
        committed = true;
    }

    return {
        ok: true,
        range: { from: dateInfo.fechaInicio, to: dateInfo.fechaFin },
        file: relPath,
        conversionsFetched: conversiones.length,
        matchedCount: matched.length,
        matched,
        unmatchedWithConversions: unmatchedScaleoBrands,
        hasChanges,
        committed,
        dryRun
    };
}

// =====================================================================
// ENTRYPOINT CLOUDFLARE WORKER (HTTP + CRON TRIGGER)
// =====================================================================
export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        try {
            const url = new URL(request.url);
            const customFrom = url.searchParams.get('from');
            const customTo = url.searchParams.get('to');
            const dryRun = url.searchParams.get('dryRun') === '1';

            const dateInfo = getNyDateInfo(customFrom, customTo);
            const result = await syncWithGitHub(env, dateInfo, dryRun);

            return new Response(JSON.stringify(result, null, 2), {
                status: 200,
                headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
            });
        } catch (err) {
            return new Response(JSON.stringify({ ok: false, error: err.message }, null, 2), {
                status: 500,
                headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
            });
        }
    },

    async scheduled(_event, env, ctx) {
        const dateInfo = getNyDateInfo();
        ctx.waitUntil(syncWithGitHub(env, dateInfo, false));
    }
};