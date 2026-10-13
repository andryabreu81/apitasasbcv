import axios from 'axios';
import https from "https";
import {pool} from '../db.js'

export const url_endpoint = process.env.apirest_url;


// Configuración para ignorar certificados self-signed (equivalente al -k de curl)
const agent = new https.Agent({  
  rejectUnauthorized: false
});



// --- CONTROLADOR PARA EXPRESS ---
export const getValoresBCV = async (req, res) => {
    try {
    // 1. Ejecutar el Login para obtener el JWT
    console.log('Autenticando...');
    const loginResponse = await axios.get('https://tc.extra.bcv.org.ve/TipoCambioBCV/api/usuario/login', {
      httpsAgent: agent,
      auth: {
        username: 'INVITADO',
        password: 'INVITADO'
      }
    });

    // Extraer el token (ajusta la propiedad según la estructura exacta de la respuesta del BCV)
    // Usualmente viene en el cuerpo como { token: "..." } o en los headers
    console.log('✅ Respuesta de login recibida:');
    let fullToken = loginResponse.headers['authorization'];
    //console.log(fullToken);

    const token = fullToken.replace('Bearer ', '');
    //console.log('✅ Token extraído correctamente:', token);

    // 2. Usar el token en la siguiente petición
    console.log('Consultando tasas bancarias...');
    const tasasResponse = await axios.get('https://tc.extra.bcv.org.ve/TipoCambioBCV/api/Consultas/fechaOperacion', {
      httpsAgent: agent,
      headers: {
        'Authorization': fullToken,
        'Accept': 'application/json'
      }
    });
    

    console.log('Datos recibidos:');
    console.log(tasasResponse.data);

    const fechaOperacion = tasasResponse.data.FECHAOPERACION; // Ejemplo: "2024-06-14T00:00:00"
    const fechaValor = tasasResponse.data.tipoDolarTCRF[0].FECHAVALOR; // Ejemplo: "2024-06-14T00:00:00"
    //console.log(tasasResponse.data.tipoDolarTCRF[0].monedaTCREFs);
    console.log('✅ Fechas extraídas:');
    console.log('Fecha de Operación:', fechaOperacion);
    console.log('Fecha Valor:', fechaValor);

    // ... dentro de tu bloque try después de la petición de tasas
    const respuestaTasas = tasasResponse.data; // El JSON que pegaste

    let tasasFiltradas = '';

    if (respuestaTasas.tipoDolarTCRF[0].monedaTCREFs) {
        const todasLasMonedas = tasasResponse.data.tipoDolarTCRF[0].monedaTCREFs;
        const targets = ['COP', 'EUR', 'RUB', 'USD'];

        tasasFiltradas = todasLasMonedas
            .filter(m => targets.includes(m.SWIFT))
            .map(m => ({
                moneda: m.SWIFT,
                pais: m.PAIS,
                compra: m.BDCOMPRABID,
                venta: m.BDVENTAASK
            }));

        console.table(tasasFiltradas); // Esto lo mostrará en una bonita tabla en la consola
    }

    // --- NUEVO: VALIDACIÓN DE DUPLICADOS POR FECHA ---
    try {
        // Consultamos si ya existe algún registro cuya fecha de creación coincida con la fecha del Excel
        // Usamos TO_CHAR para comparar solo la parte de la fecha (DD/MM/YYYY)
        console.log(`🔍 Verificando si ya existen registros para la fecha ${fechaOperacion}...`);
        const checkQuery = `
            SELECT id FROM public.tb_valores 
            where fecha_operacion::date = '${fechaOperacion}'::date 
            LIMIT 1
        `;
        const existe = await pool.query(checkQuery);
        //console.log(`Registros encontrados para la fecha ${fechaOperacion}:`, existe.rows.length);

        if (existe.rows.length > 0) {
            console.log(`⚠️ Ya existen registros para la fecha de operacion ${fechaOperacion}. Se omite la inserción.`);
            // Retornamos los datos obtenidos pero sin insertar nada
            //return { tasasFiltradas, fechaOperacion, fechaValor, nota: "Los valores de hoy ya fueron registrados." };

            return res.status(200).json({
                estatus: '201',
                mensaje: `⚠️ Ya existen registros para la fecha de operacion ${fechaOperacion}. Se omite la inserción.`,
                fechaOperacion:fechaOperacion,
                fechaValor:fechaValor,
                valores: tasasFiltradas
            });
        }
    } catch (err) {
        console.error("Error al verificar duplicados:", err.message);
        // Opcional: podrías lanzar el error o continuar
    }

    // --- 1. ENVIAR AL BUS DE SERVICIOS (AS400) UNA SOLA VEZ ---
    const payload = {
        tipoOperacion: "tasaCambio",
        fechaOperacion: fechaOperacion,
        fechaValor: fechaValor,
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
        mensaje: '✅ Tasas obtenidas con éxito y almacenadas en la base de datos',
        fechaOperacion: fechaOperacion,
        fechaValor: fechaValor,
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
