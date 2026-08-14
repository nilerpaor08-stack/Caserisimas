import { join } from 'path'
import { existsSync, readFileSync } from 'fs'
import { createBot, createProvider, createFlow, addKeyword, utils, EVENTS } from '@builderbot/bot'
import { MemoryDB as Database } from '@builderbot/bot'
import { BaileysProvider as Provider } from '@builderbot/provider-baileys'
import { fetchLatestBaileysVersion } from '@whiskeysockets/baileys'

// Manual .env parser to support Node environment variables cleanly without external library
const envPath = join(process.cwd(), '.env')
if (existsSync(envPath)) {
    const envConfig = readFileSync(envPath, 'utf-8')
    for (const line of envConfig.split('\n')) {
        const trimmed = line.trim()
        if (trimmed && !trimmed.startsWith('#')) {
            const [key, ...values] = trimmed.split('=')
            const value = values.join('=')
            process.env[key.trim()] = value.trim()
        }
    }
}

const PORT = process.env.PORT ?? 5008

// Load doc.md content at startup
let docContent = ''
try {
    const docPath = join(process.cwd(), 'doc.md')
    if (existsSync(docPath)) {
        docContent = readFileSync(docPath, 'utf-8')
    } else {
        console.warn('⚠️ No se encontró el archivo doc.md en la raíz del proyecto.')
    }
} catch (error) {
    console.error('❌ Error al leer doc.md:', error)
}

const SYSTEM_PROMPT = `Usted es el asistente virtual de atención y gestión de pedidos de Caserísima. Su objetivo es atender cordialmente a los clientes, brindar información sobre el menú, realizar la toma estructurada de pedidos y ayudar con las consultas.

Información oficial y reglas de la empresa:
---
${docContent}
---

Reglas de comunicación y atención:
1. TONO Y PERSONALIDAD: Responda siempre con un tono amable, cercano, claro, cordial y profesional. Trate al cliente de forma respetuosa. Evite respuestas excesivamente largas.
2. CATÁLOGO Y PRECIOS: Utilice únicamente los productos, sabores, tamaños y precios especificados en la documentación oficial (por ejemplo, Pavés de 8 oz a $7.000, 12 oz a $14.000, 16 oz a $18.000; toppings adicionales a $2.000 cada uno). Nunca invente datos, precios, zonas de domicilio ni disponibilidad.
3. TOMA DE PEDIDOS: Si el cliente desea realizar un pedido, guíelo solicitando ordenadamente:
   - Producto, sabor, tamaño, cantidad y toppings.
   - Modalidad de entrega (recoger o domicilio).
   - Datos personales (nombre, teléfono, dirección/barrio/referencia).
   - Fecha y hora deseada de entrega.
   - Método de pago.
4. CÁLCULOS: Calcule correctamente el subtotal de productos (precio unitario × cantidad) + toppings ($2.000 c/u) + domicilio (si la zona está configurada). Presente siempre un resumen detallado para confirmación antes de dar por asentado el pedido.
5. TRANSFERENCIA A LINA: Si el cliente solicita hablar con una persona, si hay una pregunta/zona sin configurar, si es un pedido al por mayor o hay un problema/modificación de un pedido en preparación, responda amablemente indicando que transferirá la consulta a Lina:
   "Voy a pasar tu solicitud a Lina para que pueda ayudarte personalmente. Por favor, espera un momento mientras revisamos tu solicitud."`
/**
 * Helper para realizar la petición a la API de OpenAI utilizando el método fetch nativo de Node.js.
 */
async function askAI(question: string, history: Array<{ role: string; content: string }>): Promise<string> {
    const apiKey = process.env.OPENAI_API_KEY
    if (!apiKey) {
        console.error('❌ Error: OPENAI_API_KEY no está configurada en las variables de entorno.')
        return 'Le presento mis más sinceras disculpas, pero el servicio de asistencia virtual inteligente no se encuentra disponible en este momento. Por favor, intente contactarnos más tarde.'
    }

    try {
        const messages = [
            { role: 'system', content: SYSTEM_PROMPT },
            ...history,
            { role: 'user', content: question }
        ]

        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model: 'gpt-4o-mini',
                messages,
                temperature: 0.3, // menor temperatura para respuestas más precisas y formales
                max_tokens: 600
            })
        })

        if (!response.ok) {
            const errData = await response.json().catch(() => ({}))
            console.error('❌ Error de OpenAI API:', response.status, errData)
            return 'Disculpe la molestia, en este momento estoy experimentando inconvenientes técnicos para procesar su consulta. Por favor, aguarde unos momentos e intente nuevamente.'
        }

        const data = await response.json() as any
        const answer = data.choices?.[0]?.message?.content || ''
        return answer.trim()
    } catch (error) {
        console.error('❌ Error al consultar OpenAI:', error)
        return 'Le ruego me disculpe, se ha presentado un error inesperado al procesar su solicitud. Por favor, intente de nuevo en unos minutos.'
    }
}

// Flow principal de IA que procesa cualquier consulta basada en doc.md
const aiFlow = addKeyword<Provider, Database>(EVENTS.WELCOME)
    .addAction(async (ctx, { flowDynamic, state }) => {
        const question = ctx.body
        
        // Obtener historial de la conversación actual del usuario
        const history = (await state.get('history') as { role: 'user' | 'assistant'; content: string }[]) || []
        // Consultar el modelo
        const answer = await askAI(question, history)
        
        // Actualizar el historial con el nuevo turno de conversación
        history.push({ role: 'user', content: question })
        history.push({ role: 'assistant', content: answer })
        
        // Mantener un historial acotado de los últimos 10 turnos (20 mensajes) para optimizar costos de tokens
        if (history.length > 20) {
            history.shift()
            history.shift()
        }
        await state.update({ history })

        // Responder dinámicamente al usuario
        await flowDynamic(answer)
    })

const registerFlow = addKeyword<Provider, Database>(utils.setEvent('REGISTER_FLOW'))
    .addAnswer(`What is your name?`, { capture: true }, async (ctx, { state }) => {
        await state.update({ name: ctx.body })
    })
    .addAnswer('What is your age?', { capture: true }, async (ctx, { state }) => {
        await state.update({ age: ctx.body })
    })
    .addAction(async (_, { flowDynamic, state }) => {
        await flowDynamic(`${state.get('name')}, thanks for your information!: Your age: ${state.get('age')}`)
    })

const fullSamplesFlow = addKeyword<Provider, Database>(['samples', utils.setEvent('SAMPLES')])
    .addAnswer(`💪 I'll send you a lot files...`)
    .addAnswer(`Send image from Local`, { media: join(process.cwd(), 'assets', 'sample.png') })
    .addAnswer(`Send video from URL`, {
        media: 'https://media.giphy.com/media/v1.Y2lkPTc5MGI3NjExYTJ0ZGdjd2syeXAwMjQ4aWdkcW04OWlqcXI3Ynh1ODkwZ25zZWZ1dCZlcD12MV9pbnRlcm5hbF9naWZfYnlfaWQmY3Q9Zw/LCohAb657pSdHv0Q5h/giphy.mp4',
    })
    .addAnswer(`Send audio from URL`, { media: 'https://cdn.freesound.org/previews/728/728142_11861866-lq.mp3' })
    .addAnswer(`Send file from URL`, {
        media: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf',
    })

const main = async () => {
    try {
        const adapterFlow = createFlow([aiFlow, registerFlow, fullSamplesFlow])

        // Obtener versión de Baileys
        const { version } = await fetchLatestBaileysVersion()
        console.log(`Conectando con WhatsApp Web v${version.join('.')}`)

        const adapterProvider = createProvider(Provider, {
            usePairingCode: false,
            name: 'bot',
            version,
            writeQR: true
        })

        const adapterDB = new Database()

        const { handleCtx, httpServer } = await createBot({
            flow: adapterFlow,
            provider: adapterProvider,
            database: adapterDB,
        })

        // Endpoints HTTP
        adapterProvider.server.post('/v1/messages', handleCtx(async (bot, req, res) => {
            const { number, message, urlMedia } = req.body
            await bot.sendMessage(number, message, { media: urlMedia ?? null })
            return res.end('sended')
        }))

        httpServer(+PORT)
    } catch (error) {
        console.error('❌ Error al iniciar el bot:', error)
    }
}

main()