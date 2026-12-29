import 'dotenv/config';
import {z} from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development','test','production']).default('development'),
  PORT: z.coerce.number().int().min(1).default(5000),
  MONGODB_URI: z.string().min(1),
  MONGODB_URI2: z.string().trim().pipe(z.string().regex(/^mongodb(?:\+srv)?:\/\//).or(z.literal(''))).default(''),
  LAB_RUNNER_ENABLED: z.enum(['true','false']).default('false').transform(value=>value==='true'),
  PORTFOLIO_ENABLED: z.enum(['true','false']).optional(),
  PORTFOLIO_PURGE_MODE: z.enum(['dry-run','enabled']).default('dry-run'),
  PORTFOLIO_INTERNSHIP_REAPPLICATION: z.enum(['disabled','new-completion']).default('disabled'),
  PORTFOLIO_DB_BUDGET_BYTES: z.coerce.number().int().min(0).optional(),
  ADMIN_FACTOR_KEY:z.string().min(32).or(z.literal('')).default(''),
  LINKEDIN_CLIENT_ID:z.string().trim().default(''),LINKEDIN_CLIENT_SECRET:z.string().trim().default(''),
  JWT_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  JWT_ACCESS_EXPIRY: z.coerce.number().int().min(60).default(900),
  JWT_REFRESH_EXPIRY: z.coerce.number().int().min(900).default(2592000),
  FRONTEND_URL: z.url().default('http://localhost:5173').transform(value => new URL(value).origin),
  MAIL_DOMAIN:z.string().trim().toLowerCase().pipe(z.hostname()).refine(v=>v.includes('.')&&v.length<=189,'Use a mail domain without a protocol').default('dinterns.online'),
  PUBLIC_SITE_URL: z.url().default('https://dinterns.online').transform(value => new URL(value).origin),
  CLOUDINARY_CLOUD_NAME: z.string().default(''),
  CLOUDINARY_API_KEY: z.string().default(''),
  CLOUDINARY_API_SECRET: z.string().default(''),
  RESEND_API_KEY: z.string().default(''),
  RESEND_BROADCAST_API_KEY: z.string().trim().default(''),
  RESEND_BROADCAST_SEGMENT_ID: z.string().trim().pipe(z.uuid().or(z.literal(''))).default(''),
  BREVO_API_KEY: z.string().trim().default(''),
  MAIL_PROVIDERS_JSON: z.string().trim().default(''),
  GEMINI_API_KEY: z.string().trim().default(''),
  GEMINI_MAIL_MODEL: z.string().trim().regex(/^[a-z0-9][a-z0-9.-]*$/).default('gemini-3.5-flash-lite'),
  RESEND_INBOUND_API_KEY: z.string().default(''),
  RESEND_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9+/_-]+={0,2}$/).or(z.literal('')).default(''),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  PAYU_ENV: z.enum(['test','live']).default('test'),
  PAYU_MERCHANT_KEY: z.string().trim().regex(/^[^|\s]+$/).or(z.literal('')).default(''),
  PAYU_MERCHANT_SALT: z.string().trim().regex(/^[^|\s]+$/).or(z.literal('')).default(''),
  PAYU_CALLBACK_BASE_URL: z.url().transform(value=>new URL(value).origin).or(z.literal('')).default(''),
  CERTIFICATE_FEE_PAISE: z.coerce.number().int().refine(value => value === 9900).default(9900),
  COOKIE_DOMAIN: z.string().default(''),
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
}).transform(env=>{
  const liveRender=process.env.RENDER_EXTERNAL_HOSTNAME==='dinterns-backend.onrender.com'&&process.env.IS_PULL_REQUEST!=='true';
  const liveSite=env.FRONTEND_URL==='https://dinterns.online'&&
    (liveRender||(env.NODE_ENV==='production'&&env.PUBLIC_SITE_URL===env.FRONTEND_URL));
  return {
    ...env,
    PORTFOLIO_ENABLED:env.PORTFOLIO_ENABLED===undefined?liveSite:env.PORTFOLIO_ENABLED==='true',
    PORTFOLIO_DB_BUDGET_BYTES:env.PORTFOLIO_DB_BUDGET_BYTES??(liveSite?100_000_000:0),
  };
}).superRefine((env, ctx) => {
  if(env.NODE_ENV==='production'&&env.PORTFOLIO_ENABLED&&!env.PORTFOLIO_DB_BUDGET_BYTES)ctx.addIssue({code:'custom',path:['PORTFOLIO_DB_BUDGET_BYTES'],message:'Set a measured database budget before enabling portfolios'});
  if (env.JWT_SECRET === env.JWT_REFRESH_SECRET) ctx.addIssue({code:'custom',path:['JWT_REFRESH_SECRET'],message:'Use distinct JWT secrets'});
  if (Boolean(env.PAYU_MERCHANT_KEY)!==Boolean(env.PAYU_MERCHANT_SALT)) ctx.addIssue({code:'custom',path:['PAYU_MERCHANT_KEY'],message:'Configure the PayU merchant key and salt together'});
  if (env.PAYU_CALLBACK_BASE_URL && !env.PAYU_CALLBACK_BASE_URL.startsWith('https://')) {
    ctx.addIssue({code:'custom',path:['PAYU_CALLBACK_BASE_URL'],message:'Use an HTTPS PayU callback origin'});
  }
  if (env.NODE_ENV === 'production' && (!env.FRONTEND_URL.startsWith('https://') || !env.PUBLIC_SITE_URL.startsWith('https://'))) {
    ctx.addIssue({code:'custom',path:['FRONTEND_URL'],message:'Production origins require HTTPS'});
  }
});

export const config = schema.parse(process.env);
export const production = config.NODE_ENV === 'production';
export const rulesVersion = '2026-11-28';
export const policyVersion = '2026-12-03';
export const razorpayConfigured = Boolean(config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET && config.RAZORPAY_WEBHOOK_SECRET);
const payuTestBlocked = production && config.PAYU_ENV==='test' && config.FRONTEND_URL===config.PUBLIC_SITE_URL;
export const payuConfigured = Boolean(config.PAYU_MERCHANT_KEY && config.PAYU_MERCHANT_SALT) && !payuTestBlocked;
export const paymentsConfigured = payuConfigured || razorpayConfigured;
