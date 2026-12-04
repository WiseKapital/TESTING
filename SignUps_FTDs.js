const fs = require('node:fs');
const path = require('node:path');

const SCALEO_BASE_URL = 'https://wisekapital.scaletrk.com';
const SCALEO_API_KEY = process.env.SCALEO_API_KEY;

const FULL_MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

// Si alguna brand de Scaleo tiene un nombre distinto en tu JSON, agrégala aquí (en minúsculas):
// Ejemplo: 'meta::rtisall': 'meta::retargetingimperial'
const BRAND_ALIASES = {};

if (!SCALEO_API_KEY) {
  console.error('❌ Falta el Secret SCALEO_API_KEY en GitHub Actions.');
  process.exit(1);
}

function getNyDateInfo(customFrom, customTo) {
  const hoyNy = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

  const targetDate = (customTo || '').trim() || hoyNy;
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
    fechaInicio: (customFrom || '').trim() || `${yearStr}-${monthStr}-01`,
    fechaFin: targetDate
  };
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

function normalizarNombre(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/imperial\s*sweeps/g, 'is')
    .replace(/sweepz\s*kings/g, 'swzk')
    .replace(/sweep\s*kings/g, 'swzk')
    .replace(/[^a-z0-9]/g, '');
}

function buildLookupKey(platform, name) {
  const rawKey = `${platform}::${normalizarNombre(name)}`;
  return BRAND_ALIASES[rawKey] || rawKey;
}

function calcRR(val, dayOfMonth, totalDaysInMonth) {
  const n = Number(val) || 0;
  if (n <= 0 || dayOfMonth <= 0) return 0;
  return Math.round(n * (totalDaysInMonth / dayOfMonth));
}

async function obtenerConversiones(fechaDesde, fechaHasta) {
  const url = `${SCALEO_BASE_URL}/api/v2/network/reports/conversions`;
  const filas = [];
  let page = 1;

  while (true) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'X-API-Key': SCALEO_API_KEY,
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

function agruparScaleo(conversiones) {
  const mapa = new Map();

  for (const row of conversiones) {
    if (!row.sub2) continue;
    const platform = detectarPlataforma(row.sub1);
    if (!platform) continue;

    const key = buildLookupKey(platform, row.sub2);

    if (!mapa.has(key)) {
      mapa.set(key, {
        platform,
        brand: row.sub2,
        signups: 0,
        ftd: 0
      });
    }

    const item = mapa.get(key);
    if (/cpr|reg/i.test(row.goalType)) item.signups += 1;
    if (/cpa/i.test(row.goalType) && row.revenue > 0) item.ftd += 1;
  }

  return mapa;
}

async function main() {
  const dateInfo = getNyDateInfo(process.env.CUSTOM_FROM, process.env.CUSTOM_TO);
  const relPath = path.join(String(dateInfo.year), dateInfo.monthName, 'data.json');

  console.log(`📅 Rango (NY): ${dateInfo.fechaInicio} -> ${dateInfo.fechaFin}`);
  console.log(`📄 Archivo objetivo: ${relPath}`);

  if (!fs.existsSync(relPath)) {
    console.log(`⚠️ No existe ${relPath} todavía en el repositorio.`);
    return;
  }

  const conversiones = await obtenerConversiones(dateInfo.fechaInicio, dateInfo.fechaFin);
  console.log(`✅ Conversiones descargadas de Scaleo: ${conversiones.length}`);

  const scaleoMap = agruparScaleo(conversiones);
  const jsonData = JSON.parse(fs.readFileSync(relPath, 'utf8'));

  const campañasEnJson = (jsonData.campaigns || []).map(c => ({
    platform: String(c.platform || '').trim().toLowerCase(),
    name: c.name,
    normKey: buildLookupKey(String(c.platform || '').trim().toLowerCase(), c.name)
  }));
  console.log('📋 Campañas encontradas en JSON:', JSON.stringify(campañasEnJson, null, 2));

  let hasChanges = false;
  const matched = [];
  const matchedKeys = new Set();

  if (Array.isArray(jsonData.campaigns)) {
    for (const camp of jsonData.campaigns) {
      const campPlatform = String(camp.platform || '').trim().toLowerCase();
      const lookupKey = buildLookupKey(campPlatform, camp.name);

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

      matched.push({ platform: campPlatform, campaign: camp.name, scaleoBrand: sc.brand, signups: newRegMtd, ftd: newUsersMtd });
    }
  }

  const startDayStr = dateInfo.fechaInicio.split('-')[2];
  const expectedPeriod = `${dateInfo.monthName} ${startDayStr}-${String(dateInfo.dayOfMonth).padStart(2, '0')}, ${dateInfo.year}`;
  if (jsonData.period !== expectedPeriod) {
    jsonData.period = expectedPeriod;
    hasChanges = true;
  }

  const unmatched = [];
  for (const [k, val] of scaleoMap.entries()) {
    if (!matchedKeys.has(k) && (val.signups > 0 || val.ftd > 0)) {
      unmatched.push({ platform: val.platform, brand: val.brand, normKey: k, signups: val.signups, ftd: val.ftd });
    }
  }

  console.log('🔗 Campañas actualizadas (match):', JSON.stringify(matched, null, 2));
  if (unmatched.length > 0) {
    console.log('⚠️ Brands de Scaleo con conversiones sin match en JSON:', JSON.stringify(unmatched, null, 2));
  }

  if (hasChanges) {
    fs.writeFileSync(relPath, JSON.stringify(jsonData, null, 2) + '\n', 'utf8');
    console.log(`💾 Cambios escritos en ${relPath}`);
  } else {
    console.log('ℹ️ Sin cambios en los valores, no se requiere commit.');
  }
}

main().catch(err => {
  console.error('❌ Error:', err);
  process.exit(1);
});
