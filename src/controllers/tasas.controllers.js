import axios from 'axios';
import crypto from 'crypto';
import https from "https";
import XLSX from 'xlsx';
import { pool } from '../db.js'

export const url_endpoint = process.env.apirest_url;

const TARGET_MONEDAS = ['COP', 'EUR', 'RUB', 'USD'];
const BCV_EXCEL_BASE_URL = 'https://www.bcv.org.ve/sites/default/files/EstadisticasGeneral';
const REQUEST_TIMEOUT_MS = 15000;

// Configuración TLS compatible con OpenSSL 3 (Node 18+) y servidores legados / certificados no reconocidos del BCV
const agent = new https.Agent({
  rejectUnauthorized: false,
  secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
  ciphers: 'DEFAULT:@SECLEVEL=0',
  minVersion: 'TLSv1'
});

/**
 * Convierte una fecha en formato DD/MM/YYYY a YYYY-MM-DD
 * para cumplir con el formato esperado por el Bus de servicios (AS400) y PostgreSQL.
 */
const convertirFechaDDMMYYYYaYYYYMMDD = (texto) => {
  if (!texto || typeof texto !== 'string') return null;
  const match = texto.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (!match) return null;
  const [, dd, mm, yyyy] = match;
  return `${yyyy}-${mm}-${dd}`;
};

/**
 * Genera las URLs candidatas del archivo Excel trimestral SMC del BCV:
 * 2_1_2<trimestre><año>_smc.xls (a=Q1, b=Q2, c=Q3, d=Q4).
 * Si existe BCV_EXCEL_URL en .env, se prioriza primero.
 */
const obtenerUrlsExcelBCV = (fechaReferencia = new Date()) => {
  const letrasTrimestre = ['a', 'b', 'c', 'd'];
  const mes = fechaReferencia.getMonth(); // 0..11
  const anio = fechaReferencia.getFullYear();
  const trimestreIdx = Math.floor(mes / 3);

  const construirUrl = (qIdx, year) => {
    const yy = String(year).slice(-2);
    return `${BCV_EXCEL_BASE_URL}/2_1_2${letrasTrimestre[qIdx]}${yy}_smc.xls`;
  };

  const urlActual = construirUrl(trimestreIdx, anio);
  const prevTrimestreIdx = trimestreIdx === 0 ? 3 : trimestreIdx - 1;
  const prevAnio = trimestreIdx === 0 ? anio - 1 : anio;
  const urlAnterior = construirUrl(prevTrimestreIdx, prevAnio);

  return [...new Set([
    process.env.BCV_EXCEL_URL,
    urlActual,
    urlAnterior
  ].filter(Boolean))];
};

/**
 * Selecciona la hoja más reciente del libro Excel del BCV.
 * Las hojas vienen nombradas como DDMMYYYY (ej. "08122026").
 */
const seleccionarHojaMasReciente = (workbook) => {
  const hojasConFecha = workbook.SheetNames
    .map((nombre) => {
      const match = nombre.trim().match(/^(\d{2})(\d{2})(\d{4})$/);
      if (!match) return null;
      const [, dd, mm, yyyy] = match;
      return { nombre, claveOrden: `${yyyy}${mm}${dd}` };
    })
    .filter(Boolean)
    .sort((a, b) => b.claveOrden.localeCompare(a.claveOrden));

  return hojasConFecha.length > 0 ? hojasConFecha[0].nombre : workbook.SheetNames[0];
};

/**
 * Parsea un buffer del archivo Excel SMC del BCV y extrae:
 * - fechaOperacion y fechaValor (formato YYYY-MM-DD)
 * - tasasFiltradas (USD, EUR, COP, RUB) desde la sección Bs./M.E. (Compra BID y Venta ASK)
 */
export const parsearExcelBCV = (excelBuffer, nombreHojaEspecifica = null) => {
  const workbook = XLSX.read(excelBuffer, { type: 'buffer' });
  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('El archivo Excel del BCV no contiene hojas.');
  }

  const nombreHoja = nombreHojaEspecifica || seleccionarHojaMasReciente(workbook);
  const sheet = workbook.Sheets[nombreHoja];
  if (!sheet) {
    throw new Error(`No se encontró la hoja "${nombreHoja}" en el archivo Excel del BCV.`);
  }

  const filas = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true });

  // 1. Extraer Fecha Operación y Fecha Valor
  let fechaOperacion = null;
  let fechaValor = null;

  for (const fila of filas) {
    for (const celda of fila) {
      if (typeof celda !== 'string') continue;
      if (!fechaOperacion && /Fecha\s+Operaci[oó]n/i.test(celda)) {
        fechaOperacion = convertirFechaDDMMYYYYaYYYYMMDD(celda);
      }
      if (!fechaValor && /Fecha\s+Valor/i.test(celda)) {
        fechaValor = convertirFechaDDMMYYYYaYYYYMMDD(celda);
      }
    }
    if (fechaOperacion && fechaValor) break;
  }

  if (!fechaOperacion || !fechaValor) {
    throw new Error(`No se pudieron extraer las fechas en la hoja "${nombreHoja}" (operación: ${fechaOperacion}, valor: ${fechaValor}).`);
  }

  // 2. Localizar dinámicamente las columnas de la sección Bs./M.E. (Compra BID y Venta ASK)
  let colCompraBsMe = 4;
  let colVentaBsMe = 5;

  const filaEncabezadoSeccion = filas.findIndex((fila) =>
    fila.some((celda) => typeof celda === 'string' && /Bs\.?\s*\/\s*M\.?E\.?/i.test(celda))
  );

  if (filaEncabezadoSeccion !== -1) {
    const idxBsMe = filas[filaEncabezadoSeccion].findIndex(
      (celda) => typeof celda === 'string' && /Bs\.?\s*\/\s*M\.?E\.?/i.test(celda)
    );
    if (idxBsMe !== -1) {
      colCompraBsMe = idxBsMe;
      colVentaBsMe = idxBsMe + 1;
    }
  }

  // 3. Extraer las monedas objetivo (USD, EUR, COP, RUB)
  const tasasFiltradas = [];

  for (const fila of filas) {
    const idxMoneda = fila.findIndex(
      (celda) => typeof celda === 'string' && TARGET_MONEDAS.includes(celda.trim().toUpperCase())
    );
    if (idxMoneda === -1) continue;

    const moneda = fila[idxMoneda].trim().toUpperCase();
    const pais = typeof fila[idxMoneda + 1] === 'string' ? fila[idxMoneda + 1].trim() : '';
    const compraRaw = fila[colCompraBsMe];
    const ventaRaw = fila[colVentaBsMe];

    const compraNum = Number(compraRaw);
    const ventaNum = Number(ventaRaw);

    if (!Number.isFinite(compraNum) || !Number.isFinite(ventaNum)) {
      throw new Error(`Valores inválidos en Bs./M.E. para ${moneda} en la hoja "${nombreHoja}": compra=${compraRaw}, venta=${ventaRaw}`);
    }

    tasasFiltradas.push({
      moneda,
      pais,
      compra: compraNum.toFixed(8),
      venta: ventaNum.toFixed(8)
    });
  }

  if (tasasFiltradas.length === 0) {
    throw new Error(`No se encontraron monedas objetivo (${TARGET_MONEDAS.join(', ')}) en la hoja "${nombreHoja}".`);
  }

  return {
    fuente: 'EXCEL_BCV',
    hoja: nombreHoja,
    fechaOperacion,
    fechaValor,
    tasasFiltradas
  };
};

/**
 * Parsea la respuesta XML del nuevo endpoint del BCV (<TIPOSCAMBIOAL>) sin dependencias externas.
 */
export const parsearXmlApiBCV = (xmlString) => {
  const fechaOpMatch = xmlString.match(/<TIPOSCAMBIOAL\b[^>]*\bFECHAOPERACION\s*=\s*["']([^"']+)["']/i);
  const fechaOperacion = fechaOpMatch?.[1]?.trim()?.slice(0, 10);

  // Buscar el bloque <MERCADO ...> (priorizando TIPO="OFICIAL")
  const mercados = [...xmlString.matchAll(/<MERCADO\b([^>]*)>([\s\S]*?)<\/MERCADO>/gi)];
  const mercadoMatch =
    mercados.find((m) => /\bTIPO\s*=\s*["']OFICIAL["']/i.test(m[1])) || mercados[0];

  const fechaValMatch = mercadoMatch?.[1]?.match(/\bFECHAVALOR\s*=\s*["']([^"']+)["']/i);
  const fechaValor = fechaValMatch?.[1]?.trim()?.slice(0, 10);

  if (!fechaOperacion || !fechaValor || !mercadoMatch) {
    throw new Error('No se encontraron FECHAOPERACION o FECHAVALOR en el XML del BCV.');
  }

  const extraerTag = (bloque, tag) => {
    const m = bloque.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? m[1].trim() : '';
  };

  const tasasFiltradas = [];
  const monedas = mercadoMatch[2].matchAll(/<MONEDA\b([^>]*)>([\s\S]*?)<\/MONEDA>/gi);

  for (const [, attrs, contenido] of monedas) {
    const swiftMatch = attrs.match(/\bSWIFT\s*=\s*["']([^"']+)["']/i);
    const moneda = swiftMatch?.[1]?.trim().toUpperCase();
    if (!moneda || !TARGET_MONEDAS.includes(moneda)) continue;

    const pais = extraerTag(contenido, 'PAIS');
    const compra = extraerTag(contenido, 'BDCOMPRABID');
    const venta = extraerTag(contenido, 'BDVENTAASK');

    if (!compra || !venta || compra === '-' || venta === '-') {
      throw new Error(`Valores inválidos en el XML del BCV para ${moneda}: compra=${compra}, venta=${venta}`);
    }

    tasasFiltradas.push({
      moneda,
      pais,
      compra,
      venta
    });
  }

  if (tasasFiltradas.length === 0) {
    throw new Error('El XML del BCV no devolvió ninguna de las monedas requeridas.');
  }

  return {
    fuente: 'API_BCV',
    fechaOperacion,
    fechaValor,
    tasasFiltradas
  };
};

/**
 * Plan A: Consulta la API principal del BCV (sin autenticación; pasos de login comentados por respaldo).
 */
const obtenerTasasDesdeApiBCV = async () => {
  // 1. Ejecutar el Login para obtener el JWT (comentado: el nuevo endpoint no requiere autenticación)
  /*
  console.log('Autenticando...');
  const loginResponse = await axios.get('https://tc.extra.bcv.org.ve/TipoCambioBCV/api/usuario/login', {
    httpsAgent: agent,
    timeout: REQUEST_TIMEOUT_MS,
    auth: {
      username: 'INVITADO',
      password: 'INVITADO'
    }
  });

  console.log('✅ Respuesta de login recibida:');
  const fullToken = loginResponse.headers['authorization'];
  if (!fullToken) {
    throw new Error('La API del BCV no devolvió el header Authorization.');
  }
  */

  // 2. Consultar tasas bancarias en el nuevo endpoint del BCV
  console.log('Consultando tasas bancarias...');
  // Endpoint anterior: 'https://tc.extra.bcv.org.ve/TipoCambioBCV/api/Consultas/fechaOperacion'
  const tasasResponse = await axios.get('https://tcseniat.extra.bcv.org.ve/tcseniat/resources/TipoCambio/fechaOperacion', {
    httpsAgent: agent,
    timeout: REQUEST_TIMEOUT_MS,
    headers: {
      // 'Authorization': fullToken,
      'Accept': 'application/xml, text/xml, application/json, */*'
    }
  });

  console.log('Datos recibidos:');
  console.log(tasasResponse.data);

  const respuestaTasas = tasasResponse.data;

  // El nuevo endpoint tcseniat devuelve XML (<TIPOSCAMBIOAL>)
  if (typeof respuestaTasas === 'string' && respuestaTasas.includes('<TIPOSCAMBIOAL')) {
    return parsearXmlApiBCV(respuestaTasas);
  }

  // Compatibilidad con el formato JSON del endpoint anterior
  const fechaOperacion = respuestaTasas?.FECHAOPERACION?.slice(0, 10);
  const fechaValor = respuestaTasas?.tipoDolarTCRF?.[0]?.FECHAVALOR?.slice(0, 10);
  const todasLasMonedas = respuestaTasas?.tipoDolarTCRF?.[0]?.monedaTCREFs;

  if (!fechaOperacion || !fechaValor || !Array.isArray(todasLasMonedas)) {
    throw new Error('Estructura inesperada en la respuesta de la API principal del BCV.');
  }

  const tasasFiltradas = todasLasMonedas
    .filter((m) => TARGET_MONEDAS.includes(m.SWIFT))
    .map((m) => ({
      moneda: m.SWIFT,
      pais: m.PAIS,
      compra: m.BDCOMPRABID,
      venta: m.BDVENTAASK
    }));

  if (tasasFiltradas.length === 0) {
    throw new Error('La API principal del BCV no devolvió ninguna de las monedas requeridas.');
  }

  return {
    fuente: 'API_BCV',
    fechaOperacion,
    fechaValor,
    tasasFiltradas
  };
};

/**
 * Plan B: Descarga y analiza el archivo Excel SMC del BCV cuando la API principal falla.
 */
const obtenerTasasDesdeExcelBCV = async () => {
  const urlsCandidatas = obtenerUrlsExcelBCV();
  let ultimoError = null;

  for (const url of urlsCandidatas) {
    try {
      console.log(`📥 [Plan B] Descargando Excel del BCV desde: ${url}`);
      const excelResponse = await axios.get(url, {
        httpsAgent: agent,
        responseType: 'arraybuffer',
        timeout: REQUEST_TIMEOUT_MS
      });

      const resultado = parsearExcelBCV(excelResponse.data);
      console.log(`✅ [Plan B] Excel procesado correctamente (hoja: ${resultado.hoja}).`);
      return resultado;
    } catch (err) {
      ultimoError = err;
      console.warn(`⚠️ [Plan B] No se pudo procesar ${url}: ${err.message}`);
    }
  }

  throw new Error(`No se pudo obtener ni procesar el Excel del BCV: ${ultimoError?.message || 'Error desconocido'}`);
};

// --- CONTROLADOR PARA EXPRESS ---
export const getValoresBCV = async (req, res) => {
  try {
    let datosBCV;

    try {
      datosBCV = await obtenerTasasDesdeApiBCV();
    } catch (apiError) {
      console.error(
        '⚠️ Error en la API principal del BCV, ejecutando Plan B (Excel):',
        {
          code: apiError.code,
          status: apiError.response?.status,
          message: apiError.message,
          data: apiError.response?.data
        }
      );
      datosBCV = await obtenerTasasDesdeExcelBCV();
    }

    const { fuente, fechaOperacion, fechaValor, tasasFiltradas } = datosBCV;

    console.log(`✅ Fechas extraídas (${fuente}):`);
    console.log('Fecha de Operación:', fechaOperacion);
    console.log('Fecha Valor:', fechaValor);
    console.table(tasasFiltradas);

    // --- VALIDACIÓN DE DUPLICADOS POR FECHA ---
    try {
      console.log(`🔍 Verificando si ya existen registros para la fecha ${fechaOperacion}...`);
      const checkQuery = `
        SELECT id FROM public.tb_valores 
        WHERE fecha_operacion::date = $1::date 
        LIMIT 1
      `;
      const existe = await pool.query(checkQuery, [fechaOperacion]);

      if (existe.rows.length > 0) {
        console.log(`⚠️ Ya existen registros para la fecha de operacion ${fechaOperacion}. Se omite la inserción.`);

        return res.status(200).json({
          estatus: '201',
          fuente,
          mensaje: `⚠️ Ya existen registros para la fecha de operacion ${fechaOperacion}. Se omite la inserción.`,
          fechaOperacion,
          fechaValor,
          valores: tasasFiltradas
        });
      }
    } catch (err) {
      console.error("Error al verificar duplicados:", err.message);
    }

    // --- 1. ENVIAR AL BUS DE SERVICIOS (AS400) UNA SOLA VEZ ---
    const payload = {
      tipoOperacion: "tasaCambio",
      fechaOperacion,
      fechaValor,
      valores: tasasFiltradas
    };

    console.log('📤 Payload preparado para enviar al endpoint:', url_endpoint);
    console.log('📤 Enviando datos al endpoint:', JSON.stringify(payload));

    // Envío de json al endpoint de la API REST que almacena los datos en el AS400
    const response = await fetch(url_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const responseBus = await response.json();
    console.log('📥 Respuesta del servidor EndPoint:', responseBus);

    // Validamos que el estatus HTTP sea exitoso y que la respuesta contenga la propiedad 'data' (incluso si viene vacía "")
    const esRespuestaExitosa = response.ok && responseBus && ('data' in responseBus);

    if (!esRespuestaExitosa) {
      throw new Error(`Error HTTP en la petición al endpoint del BUS de servicios: ${response.status} ${response.statusText} - ${JSON.stringify(responseBus)}`);
    }

    // --- 2. SI LA RESPUESTA DEL BUS ES EXITOSA, GUARDAR EN BASE DE DATOS LOCAL ---
    const queryText = `
      INSERT INTO public.tb_valores 
      (codigo_pais, compra, venta, create_at, modify_at, update_at, fecha_operacion, fecha_valor, active, moneda) 
      VALUES ($1, $2, $3, now(), now(), now(), $4, $5, 1, $6)
    `;

    for (const tasa of tasasFiltradas) {
      try {
        const values = [
          tasa.pais,
          tasa.compra,
          tasa.venta,
          fechaOperacion,
          fechaValor,
          tasa.moneda
        ];

        await pool.query(queryText, values);
        console.log(`✅ Tasa ${tasa.moneda} guardada correctamente.`);
      } catch (dbError) {
        console.error(`❌ Error insertando la moneda ${tasa.moneda}:`, dbError.message);
      }
    }

    // --- 3. RETORNAR RESPUESTA AL CLIENTE FUERA DEL CICLO ---
    return res.status(200).json({
      estatus: '200',
      fuente,
      mensaje: '✅ Tasas obtenidas con éxito y almacenadas en la base de datos',
      fechaOperacion,
      fechaValor,
      valores: tasasFiltradas
    });

  } catch (error) {
    console.error('Error en la operación:', error.response ? error.response.data : error.message);
    return res.status(500).json({
      estatus: '500',
      mensaje: 'Error en la operación',
      error: error.message
    });
  }
};
// --- CONTROLADOR PARA OBTENER HISTÓRICOS DESDE POSTGRESQL ---
export const getHistoricoBCV = async (req, res) => {
  try {
    const { moneda, fecha_desde, fecha_hasta, limit = 1000 } = req.query;
    let query = `
      SELECT 
        id, 
        codigo_pais, 
        moneda, 
        compra, 
        venta, 
        TO_CHAR(fecha_operacion, 'YYYY-MM-DD') as fecha_operacion, 
        TO_CHAR(fecha_valor, 'YYYY-MM-DD') as fecha_valor, 
        TO_CHAR(create_at, 'YYYY-MM-DD HH24:MI:SS') as create_at 
      FROM public.tb_valores 
      WHERE 1=1
    `;
    const params = [];
    let paramIndex = 1;

    if (moneda && moneda !== 'TODAS') {
      query += ` AND UPPER(moneda) = $${paramIndex++}`;
      params.push(moneda.toUpperCase());
    }
    if (fecha_desde) {
      query += ` AND fecha_operacion >= $${paramIndex++}::date`;
      params.push(fecha_desde);
    }
    if (fecha_hasta) {
      query += ` AND fecha_operacion <= $${paramIndex++}::date`;
      params.push(fecha_hasta);
    }

    query += ` ORDER BY fecha_operacion DESC, id DESC LIMIT $${paramIndex}`;
    params.push(parseInt(limit, 10) || 1000);

    const result = await pool.query(query, params);

    return res.status(200).json({
      estatus: '200',
      total: result.rows.length,
      historicos: result.rows
    });
  } catch (error) {
    console.error('❌ Error al obtener históricos:', error.message);
    return res.status(500).json({
      estatus: '500',
      mensaje: 'Error al consultar históricos en base de datos',
      error: error.message
    });
  }
};
