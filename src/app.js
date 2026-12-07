import cors from 'cors'
import express from 'express'
import morgan from 'morgan'
import { errorHandler, notFound } from './middleware/errorHandler.js'
import routes from './routes/index.js'

const app = express()

app.use(cors({ origin: process.env.CLIENT_ORIGIN?.split(',') || '*' }))
// rawBody keeps the exact bytes: the Razorpay webhook's signature is checked against them, not the parsed JSON
app.use(
  express.json({
    limit: '1mb',
    verify: (req, res, buf) => {
      req.rawBody = buf
    },
  }),
)
app.use(express.urlencoded({ extended: true }))
if (process.env.NODE_ENV !== 'test') app.use(morgan('dev'))

app.get('/', (req, res) => res.json({ success: true, message: 'ALEOS API is running' }))
app.use(routes)

app.use(notFound)
app.use(errorHandler)

export default app
