import bcrypt from 'bcryptjs';
import {Router,type NextFunction,type Request,type Response} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {audit,candidateName,duplicate,email,ensure,key,mobile,password,send} from './http.js';
import {transaction,users} from './models.js';

export const employeePages=['overview','applications','submissions','users','domains','examinations','reviews','support','support-mails',
  'send-mail','notifications','payments','promos','certificates','coordinators','settings'] as const;
const pageList=z.array(z.enum(employeePages)).max(employeePages.length).transform(pages=>[...new Set(pages)]);
const readOnlyPages=new Set<string>(['overview','users','payments','certificates','coordinators','settings']);
const allowedPages=new Set<string>(employeePages);
export const upiAddress=z.string().trim().toLowerCase().max(100)
  .regex(/^[a-z0-9][a-z0-9._-]{1,79}@[a-z][a-z0-9]{1,39}$/,'Enter a valid UPI ID, such as name@bank');

export function adminPageAccess(req:Request,_res:Response,next:NextFunction){
  if(req.account.role==='admin')return next();
  ensure(req.account.role==='employee',403,'Administrator or employee access required');
  const section=req.path.split('/')[1];
  const pages=new Set(req.account.employeePages??[]);
  const reading=req.method==='GET'||req.method==='HEAD';
  if(section==='domain-options'&&reading&&['domains','applications','submissions'].some(page=>pages.has(page)))return next();
  if(section==='coordinator-commission'&&reading&&pages.has('settings'))return next();
  const page=({dashboard:'overview',announcements:'notifications',messages:'notifications','notification-recipients':'notifications'} as Record<string,string>)[section]??section;
  ensure(section!=='coordinators'||!req.path.endsWith('/payout-qr'),403,'Only admins can prepare coordinator payouts');
  ensure(allowedPages.has(page)&&pages.has(page)&&(reading||(!readOnlyPages.has(page)&&req.method!=='DELETE')),403,
    'You do not have permission to perform this action');
  next();
}

export function canSupport(account:Request['account']){
  return account.role==='admin'||(account.role==='employee'&&account.employeePages?.includes('support'));
}

const fields='fullName email mobileNumber accountStatus employeePages employeeUpiId';
export const manageEmployees=Router();
manageEmployees.get('/',async(_req,res)=>send(res,await users.find({role:'employee'}).select(fields).sort({fullName:1}).lean()));
manageEmployees.post('/',async(req,res)=>{
  const input=z.object({fullName:candidateName,email,mobileNumber:mobile,password,pages:pageList}).strict().parse(req.body);
  const passwordHash=await bcrypt.hash(input.password,config.NODE_ENV==='test'?4:12);
  try{
    const employee=await transaction(async()=>{
      const row=await users.create({fullName:input.fullName,email:input.email,mobileNumber:input.mobileNumber,
        role:'employee',passwordHash,employeePages:input.pages});
      await audit(req.account._id,'employee.create',row._id,{pages:input.pages});
      return row;
    });
    send(res,{_id:employee._id,fullName:employee.fullName},201);
  }catch(error){
    if(duplicate(error))ensure(false,409,'This email address or mobile number is already registered');
    throw error;
  }
});
manageEmployees.patch('/:id',async(req,res)=>{
  const {pages}=z.object({pages:pageList}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await users.findOneAndUpdate({_id:key(req),role:'employee'},{$set:{employeePages:pages}});
    ensure(row,404,'Employee not found');
    await audit(req.account._id,'employee.permissions',row._id,{pages});
  });
  send(res,{pages});
});
