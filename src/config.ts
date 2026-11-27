import 'dotenv/config';
import {z} from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development','test','production']).default('development'),
  PORT: z.coerce.number().int().min(1).default(5000),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  JWT_ACCESS_EXPIRY: z.coerce.number().int().min(60).default(900),
  JWT_REFRESH_EXPIRY: z.coerce.number().int().min(900).default(2592000),
  FRONTEND_URL: z.url().default('http://localhost:5173').transform(value => new URL(value).origin),
  PUBLIC_SITE_URL: z.url().default('https://dinterns.online').transform(value => new URL(value).origin),
  CLOUDINARY_CLOUD_NAME: z.string().default(''),
  CLOUDINARY_API_KEY: z.string().default(''),
  CLOUDINARY_API_SECRET: z.string().default(''),
  RESEND_API_KEY: z.string().default(''),
  RESEND_INBOUND_API_KEY: z.string().default(''),
  RESEND_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9+/_-]+={0,2}$/).or(z.literal('')).default(''),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  CERTIFICATE_FEE_PAISE: z.coerce.number().int().refine(value => value === 9900).default(9900),
  COOKIE_DOMAIN: z.string().default(''),
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
}).superRefine((env, ctx) => {
  if (env.JWT_SECRET === env.JWT_REFRESH_SECRET) ctx.addIssue({code:'custom',path:['JWT_REFRESH_SECRET'],message:'Use distinct JWT secrets'});
  if (env.NODE_ENV === 'production' && (!env.FRONTEND_URL.startsWith('https://') || !env.PUBLIC_SITE_URL.startsWith('https://'))) {
    ctx.addIssue({code:'custom',path:['FRONTEND_URL'],message:'Production origins require HTTPS'});
  }
});

export const config = schema.parse(process.env);
export const production = config.NODE_ENV === 'production';
export const rulesVersion = '2026-11-26.2';
export const policyVersion = '2026-11-27.2';
export const paymentsConfigured = Boolean(config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET && config.RAZORPAY_WEBHOOK_SECRET);
