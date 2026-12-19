import {eraseEmployee} from './account-deletion.js';
import bcrypt from 'bcryptjs';
import {Router,type NextFunction,type Request,type Response} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {audit,candidateName,duplicate,email,ensure,key,mobile,password,send} from './http.js';
import {transaction,users,sessions,employeeTasks,emailOtps} from './models.js';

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
manageEmployees.get('/',async(_req,res)=>send(res,await users.find({role:'employee',employeeRemovedAt:null}).select(fields).sort({fullName:1}).lean()));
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
    const row=await users.findOneAndUpdate({_id:key(req),role:'employee',employeeRemovedAt:null},{$set:{employeePages:pages}});
    ensure(row,404,'Employee not found');
    await audit(req.account._id,'employee.permissions',row._id,{pages});
  });
  send(res,{pages});
});

const staff=(id:string)=>({_id:id,role:'employee',employeeRemovedAt:null});
async function revoke(employee:{_id:unknown;email?:string}){
  await sessions.deleteMany({userId:employee._id});
  if(employee.email)await emailOtps.deleteMany({email:employee.email});
}

manageEmployees.post('/:id/reset-password',async(req,res)=>{
  const id=key(req),input=z.object({password}).strict().parse(req.body);
  const passwordHash=await bcrypt.hash(input.password,config.NODE_ENV==='test'?4:12);
  await transaction(async()=>{
    const row=await users.findOneAndUpdate(staff(id),{$set:{passwordHash},$inc:{sessionVersion:1}});
    ensure(row,404,'Employee not found');
    await revoke(row);
    await audit(req.account._id,'employee.password_reset',row._id);
  });
  send(res,{updated:true});
});

manageEmployees.delete('/:id',async(req,res)=>{
  const id=key(req);
  await transaction(()=>eraseEmployee(id,req.account._id));
  send(res,{removed:true});
});

export const myTasks=Router();
const tasks=(employeeId:string)=>employeeTasks.find({employeeId}).select('-employeeId').sort({createdAt:-1}).lean();
myTasks.get('/',async(req,res)=>send(res,await tasks(req.account._id)));
manageEmployees.get('/:id/tasks',async(req,res)=>{
  const id=key(req);
  ensure(await users.exists(staff(id)),404,'Employee not found');
  send(res,await tasks(id));
});
manageEmployees.post('/:id/tasks',async(req,res)=>{
  const employeeId=key(req);
  const input=z.object({title:z.string().trim().min(1).max(120),brief:z.string().trim().min(1).max(2000),
    priority:z.enum(['Normal','High']),due:z.string().date()}).strict().parse(req.body);
  ensure(input.due>=new Date(Date.now()+330*60000).toISOString().slice(0,10),400,'Choose today or a future deadline');
  const task=await transaction(async()=>{
    ensure(await users.exists({...staff(employeeId),accountStatus:'active'}),404,'Active employee not found');
    const row=await employeeTasks.create({...input,employeeId,status:'Assigned'});
    await audit(req.account._id,'employee.task_assign',row._id,{employeeId});
    return row;
  });
  send(res,{id:task._id},201);
});

const note=z.string().trim().min(1).max(2000);
myTasks.patch('/:id',async(req,res)=>{
  const input=z.union([z.object({status:z.literal('In progress')}).strict(),
    z.object({status:z.literal('Submitted'),submission:note}).strict()]).parse(req.body);
  const start=input.status==='In progress';
  const row=await employeeTasks.findOneAndUpdate({_id:key(req),employeeId:req.account._id,
    status:start?{$in:['Assigned','Changes requested']}:'In progress'},
    {$set:start?input:{...input,submittedAt:new Date()}});
  ensure(row,409,'Task unavailable or already updated. Refresh your dashboard.');
  send(res,{updated:true});
});
manageEmployees.patch('/:id/tasks/:taskId',async(req,res)=>{
  const employeeId=key(req);
  const input=z.union([z.object({status:z.literal('Completed')}).strict(),
    z.object({status:z.literal('Changes requested'),feedback:note}).strict()]).parse(req.body);
  await transaction(async()=>{
    ensure(await users.exists(staff(employeeId)),404,'Employee not found');
    const row=await employeeTasks.findOneAndUpdate({_id:key(req,'taskId'),employeeId,status:'Submitted'},
      {$set:input.status==='Completed'?{...input,completedAt:new Date()}:input});
    ensure(row,409,'Only submitted tasks can be reviewed');
    await audit(req.account._id,'employee.task_review',row._id,{employeeId,status:input.status});
  });
  send(res,{updated:true});
});
