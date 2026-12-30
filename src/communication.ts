import {recipientOptions,recipientsFor} from './recipients.js';
import {randomBytes} from 'node:crypto';
import {Router,type Request} from 'express';
import {rateLimit} from 'express-rate-limit';
import {limitOptions,perAccount} from './request-limits.js';
import {config} from './config.js';
import {z} from 'zod';
import {users,notifications,conversations,messages,tickets,supportScreenshots,enrollments,announcements,domains,transaction} from './models.js';
import {audit,candidateName,email,equal,ensure,key,noStore,notify,oid,send,string} from './http.js';
import {tracking} from './workflow.js';
import {supportMessageParts} from './admin-mail-format.js';
import {ticketDay,closeDueTickets,closedText,deadlineText,guestProof,overdue,reopen,reopenUntil,ticketNotice} from './ticket-lifecycle.js';
import {canSupport} from './employees.js';
import {createTicketWithScreenshots,deleteTicketScreenshot,parseScreenshots,screenshotExpiry,viewSupportScreenshot} from './support-screenshots.js';
export const ticketStatuses=['Open','In Progress','Awaiting Student Reply','Resolved','Closed'] as const;
export const categories=['Account & Login','Internship Application','Offer Letter','Task Download','Task Submission','Submission Review','Certificate','Payment','Profile Correction','Technical Issue','Other'] as const;
const body=z.object({content:string(1,5000),sender:z.enum(['support','info']).optional(),closeDays:z.number().int().min(1).max(30).optional(),closeNow:z.boolean().optional(),reopenBlocked:z.literal(true).optional()}).strict();
const messageRole=(account:Request['account']|null)=>account&&canSupport(account)?'admin':'student';
const pageNo=(req:Request)=>z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page);
async function addMessage(conversation:Record<string,any>,actor:Request['account']|null,content:string){
  const now=new Date(),senderRole=messageRole(actor);
  const entry=await messages.create({conversationId:conversation._id,senderId:actor?._id,senderRole,content});
  await conversations.updateOne({_id:conversation._id},{$set:{lastAuthorRole:senderRole,[senderRole+'ReadAt']:now}});
  return entry;
}
function conversationAccess(req:Request){return canSupport(req.account)?{}:{userId:req.account._id};}
export const notificationRoutes=Router();
notificationRoutes.get('/',async(req,res)=>{
  const page=pageNo(req),filter={userId:req.account._id};
  // A closed bell only needs a cursor and a badge, never the inbox bodies.
  if(req.query.summary==='1'){
    const [items,unread]=await Promise.all([
      notifications.find(filter).sort({createdAt:-1,_id:-1}).limit(1).select('_id createdAt readAt popup').lean(),
      notifications.countDocuments({...filter,readAt:{$exists:false}}),
    ]);
    return send(res,{items,unread});
  }
  const [items,unread,total]=await Promise.all([
    notifications.find(filter).sort({createdAt:-1,_id:-1}).skip((page-1)*20).limit(20).lean(),
    notifications.countDocuments({...filter,readAt:{$exists:false}}),notifications.countDocuments(filter),
  ]);
  send(res,{items,unread,total,page,limit:20});
});
notificationRoutes.get('/pending-popup',async(req,res)=>{
  const next=await notifications.findOne({userId:req.account._id,popup:true,readAt:{$exists:false}})
    .sort({createdAt:1,_id:1}).lean();
  send(res,next);
});
notificationRoutes.patch('/read-all',async(req,res)=>{
  await notifications.updateMany({userId:req.account._id,readAt:{$exists:false}},{$set:{readAt:new Date()}});
  send(res,{updated:true});
});
notificationRoutes.patch('/:id/read',async(req,res)=>{
  const row=await notifications.findOneAndUpdate({_id:key(req),userId:req.account._id},[
    {$set:{readAt:{$ifNull:['$readAt',new Date()]}}},
  ]);
  ensure(row,404,'Notification not found');send(res,{updated:true});
});
export const conversationRoutes=Router();
conversationRoutes.get('/:id/messages',async(req,res)=>{
  const page=pageNo(req);
  const row=await conversations.findOne({_id:key(req),...conversationAccess(req),ticketId:{$exists:true}}).lean();
  ensure(row,404,'Conversation not found');
  const filter={conversationId:row._id};
  const [items,total]=await Promise.all([messages.find(filter).sort({_id:-1}).skip((page-1)*30).limit(30).lean(),messages.countDocuments(filter)]);
  send(res,{conversation:row,items:items.reverse().map(item=>({...item,parts:supportMessageParts(item.content)})),total,page,limit:30});
});
conversationRoutes.patch('/:id/read',async(req,res)=>{
  const row=await conversations.findOneAndUpdate({_id:key(req),...conversationAccess(req),ticketId:{$exists:true}},{$set:{[messageRole(req.account)+'ReadAt']:new Date()}},{timestamps:false});
  ensure(row,404,'Conversation not found');send(res,{updated:true});
});
const ticketFields=z.object({category:z.enum(categories),subject:string(4,150),description:string(10,5000)});
async function createTicket(fields:Record<string,unknown>,actor:Request['account']|null){
  const ticket=await tickets.create({...fields,ticketId:'DI-T-'+randomBytes(6).toString('hex').toUpperCase(),status:'Open',priority:'Normal'});
  const chat=await conversations.create({userId:ticket.userId,enrollmentId:ticket.enrollmentId,ticketId:ticket._id,subject:ticket.subject});
  await addMessage(chat,actor,ticket.description);
  return ticket;
}
export const contactRoutes=Router();
contactRoutes.post('/',rateLimit({...limitOptions,windowMs:15*60_000,limit:config.NODE_ENV==='test'?100:5}),parseScreenshots,async(req,res)=>{
  const input=ticketFields.extend({fullName:candidateName,email,phone:string(7,25).regex(/^\+?[\d ().-]+$/,'Enter a valid phone number').optional()}).strict().parse(req.body);
  const {fullName,...fields}=input;
  const ticket=await createTicketWithScreenshots(req.files as Express.Multer.File[]??[],()=>createTicket({...fields,studentName:fullName},null));
  send(res,{ticketId:ticket.ticketId},201);
});
export const supportRoutes=Router();
const memberUploadLimit=rateLimit({...limitOptions,keyGenerator:perAccount,windowMs:15*60_000,limit:config.NODE_ENV==='test'?100:5});
supportRoutes.post('/tickets',(req,res,next)=>req.is('multipart/form-data')?memberUploadLimit(req,res,next):next(),parseScreenshots,async(req,res)=>{
  const input=ticketFields.extend({enrollmentId:oid.optional()}).strict().parse(req.body);
  const row=await createTicketWithScreenshots(req.files as Express.Multer.File[]??[],async()=>{
    const enrollment=input.enrollmentId?await enrollments.findOne({_id:input.enrollmentId,userId:req.account._id}):null;
    ensure(!input.enrollmentId||enrollment,404,'Related internship not found');
    return createTicket({...input,studentName:req.account.fullName,email:req.account.email,phone:req.account.mobileNumber,
      studentInternshipId:enrollment?.studentInternshipId,userId:req.account._id},req.account);
  });
  send(res,row,201);
});
supportRoutes.get('/tickets',async(req,res)=>{
  const page=pageNo(req),filter={userId:req.account._id};
  send(res,{items:await tickets.find(filter).sort({updatedAt:-1}).skip((page-1)*20).limit(20).lean(),total:await tickets.countDocuments(filter),page,limit:20});
});
export async function ticketDetail(req:Request):Promise<Record<string,any>>{
  const row=await tickets.findOne({_id:key(req),...conversationAccess(req),ticketId:{$exists:true}}).lean();
  ensure(row,404,'Ticket not found');
  if(overdue(row)){
    await closeDueTickets(new Date(),key(req));
    return ticketDetail(req);
  }
  const conversation=await conversations.findOne({ticketId:row._id}).select('_id');
  const related=canSupport(req.account)&&row.enrollmentId?await enrollments.findById(row.enrollmentId).select('studentInternshipId internshipStatus certificatePaymentStatus').lean():null;
  const screenshots=canSupport(req.account)?await supportScreenshots.find({ticketId:row._id}).sort({_id:1}).select('_id').lean():undefined;
  return {...row,conversationId:conversation?._id,related,screenshots};
}
supportRoutes.get('/tickets/:id',async(req,res)=>send(res,await ticketDetail(req)));
export async function replyTicket(req:Request){
  const {content,sender,closeDays,closeNow,reopenBlocked}=body.parse(req.body);
  const staff=canSupport(req.account);
  ensure(staff||(!sender&&!closeDays&&!closeNow),403,'Only support staff can choose reply options');
  ensure(!reopenBlocked||req.account.role==='admin',403,'Only admins can close without reopening');
  ensure(!reopenBlocked||closeNow,400,'Close the ticket to block reopening');
  ensure(!closeDays||!closeNow,400,'Select one closure option');
  return transaction(async()=>{
    const row=await tickets.findOne({_id:key(req),...conversationAccess(req),ticketId:{$exists:true}});
    ensure(row,404,'Ticket not found');
    ensure(!['Closed','Resolved'].includes(row.status)&&!overdue(row),409,'Reopen this ticket before replying');
    const conversation=await conversations.findOne({ticketId:row._id});
    ensure(conversation,404,'Ticket conversation not found');
    const result=await addMessage(conversation,req.account,content);
    const now=new Date();
    row.status=closeNow?'Closed':staff?'Awaiting Student Reply':'In Progress';
    row.closedAt=closeNow?now:undefined;
    row.reopenBlocked=reopenBlocked;
    row.autoCloseStartedAt=closeDays?now:undefined;
    row.autoCloseAt=closeDays?new Date(now.getTime()+closeDays*ticketDay):undefined;
    await row.save();
    if(staff){
      const lines=[row.subject,content];
      if(closeDays)lines.push('Still need help? Reply in your ticket before '+deadlineText(row.autoCloseAt)+
        '. Otherwise, it will close automatically after '+closeDays+(closeDays===1?' day.':' days.'));
      if(closeNow)lines.push(closedText(row));
      await ticketNotice(row,lines,sender,true);
      await audit(req.account._id,'support.reply',row._id,{status:row.status,closeDays,reopenBlocked});
    }
    return result;
  });
}
supportRoutes.post('/tickets/:id/reopen',async(req,res)=>{
  await transaction(async()=>{
    const row=await tickets.findOne({_id:key(req),userId:req.account._id});
    ensure(row,404,'Ticket not found');
    await reopen(row);
    await audit(req.account._id,'support.reopen',row._id);
  });
  send(res,{updated:true});
});

// Guests receive a private, ticket-specific capability in the email fragment.
// POST keeps the proof out of server URL logs and prevents email scanners reopening a request.
contactRoutes.post('/follow-up',rateLimit({...limitOptions,windowMs:60_000,limit:30}),async(req,res)=>{
  noStore(res);
  const {id,proof,action,content}=z.object({id:oid,proof:z.string().regex(/^[a-f0-9]{64}$/),
    action:z.enum(['view','reply','reopen']),content:string(1,5000).optional()}).strict().parse(req.body);
  const guest=await tickets.findOne({_id:id,userId:null}).select('email status autoCloseAt').lean();
  ensure(guest&&equal(guestProof(guest),proof),404,'Ticket link is invalid or expired');
  if(overdue(guest))await closeDueTickets(new Date(),id);
  const ticket=await transaction(async()=>{
    const row=await tickets.findOne({_id:id,userId:null});
    ensure(row&&equal(guestProof(row),proof),404,'Ticket link is invalid or expired');
    if(action==='reopen')await reopen(row);
    if(action==='reply'){
      ensure(content,400,'Write a reply first');
      ensure(!['Closed','Resolved'].includes(row.status)&&!overdue(row),409,'This ticket is closed. Refresh to view its status.');
      const conversation=await conversations.findOne({ticketId:row._id});
      ensure(conversation,404,'Ticket conversation not found');
      await addMessage(conversation,null,content);
      await tickets.updateOne({_id:id},{$set:{status:'In Progress'},$unset:{autoCloseAt:1,autoCloseStartedAt:1}});
    }
    return tickets.findById(id).select('ticketId subject status autoCloseAt closedAt updatedAt reopenBlocked').lean();
  });
  send(res,ticket);
});
supportRoutes.post('/tickets/:id/reply',async(req,res)=>send(res,await replyTicket(req),201));
export const adminCommunication=Router();
adminCommunication.get('/notification-recipients',recipientsFor('notification'));
adminCommunication.get('/notification-recipients/options',async(_req,res)=>{
  noStore(res);
  send(res,await recipientOptions());
});
adminCommunication.post('/notification-recipients/send',async(req,res)=>{
  const {userIds,title,body}=z.object({
    userIds:z.array(oid).min(1).max(10000),title:string(1,150),body:string(1,4000),
  }).strict().parse(req.body);
  const ids=[...new Set(userIds.map(id=>id.toLowerCase()))];
  await transaction(async()=>{
    const count=await users.countDocuments({_id:{$in:ids},accountStatus:'active'});
    ensure(count===ids.length,409,'Some accounts are no longer active. Refresh your selection and try again.');
    for(let i=0;i<ids.length;i+=250){
      await notifications.insertMany(ids.slice(i,i+250).map(userId=>({userId,title,body,popup:true})));
    }
    await audit(req.account._id,'notification.send',req.account._id,{recipients:ids.length});
  });
  send(res,{recipients:ids.length},201);
});
adminCommunication.get('/support/tickets/:id',async(req,res)=>{
  noStore(res);
  send(res,await ticketDetail(req));
});
adminCommunication.get('/support/tickets/:id/screenshots/:imageId',async(req,res)=>{
  noStore(res);
  const {format,bytes}=await viewSupportScreenshot(key(req),key(req,'imageId'));
  res.type(format==='jpg'?'image/jpeg':'image/'+format).send(bytes);
});
adminCommunication.delete('/support/tickets/:id/screenshots/:imageId',async(req,res)=>{
  await deleteTicketScreenshot(key(req),key(req,'imageId'));
  await audit(req.account._id,'support.screenshot.delete',key(req));
  res.sendStatus(204);
});
adminCommunication.post('/support/tickets/:id/reply',async(req,res)=>send(res,await replyTicket(req),201));
adminCommunication.patch('/support/tickets/:id/status',async(req,res)=>{
  const input=z.object({status:z.enum(ticketStatuses),reopenBlocked:z.literal(true).optional(),priority:z.enum(['Low','Normal','High','Urgent'])}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await tickets.findById(key(req));
    ensure(row,404,'Ticket not found');
    const now=new Date();
    ensure(!overdue(row),409,'The deadline has passed. Refresh this ticket to see its closure.');
    ensure(!input.reopenBlocked||input.status==='Closed',400,'Close the ticket to block reopening');
    ensure(req.account.role==='admin'||(!input.reopenBlocked&&!(row.reopenBlocked&&input.status!=='Closed')),403,'Only admins can change this closure');
    if(row.status==='Closed'&&input.status!=='Closed')ensure(now<reopenUntil(row),409,'The seven-day reopening window has ended.');
    const closedAt=input.status==='Closed'
      ?(row.status==='Closed'?row.closedAt??row.updatedAt??now:now):undefined;
    await tickets.updateOne({_id:row._id},closedAt
      ?{$set:{...input,closedAt},$unset:{autoCloseAt:1,autoCloseStartedAt:1}}
      :{$set:input,$unset:{reopenBlocked:1,closedAt:1,...(input.status==='Awaiting Student Reply'?{}:{autoCloseAt:1,autoCloseStartedAt:1})}});
    if(row.status!==input.status){
      // Closed attachments are queued atomically when the ticket is purged.
      await supportScreenshots.updateMany({ticketId:row._id,deleting:{$ne:true}},input.status==='Resolved'
        ?{$set:{deleteAfter:screenshotExpiry(now)}}
        :{$unset:{deleteAfter:1}});
    }
    if(closedAt&&(row.status!=='Closed'||(input.reopenBlocked&&!row.reopenBlocked))){
      row.reopenBlocked=input.reopenBlocked;
      row.status='Closed';
      row.closedAt=closedAt;
      await ticketNotice(row,[row.subject,closedText(row)]);
    }else if(row.userId)await notify(row.userId,'Support ticket updated',input.status,'/student/support?record='+row._id);
    await audit(req.account._id,'support.status',row._id,input);
  });
  send(res,{updated:true});
});
adminCommunication.post('/messages',async(req,res)=>{
  const input=z.object({userId:oid,enrollmentId:oid.optional(),subject:string(1,150),content:string(1,5000),clarification:z.boolean().default(false)}).strict().parse(req.body);
  const entry=await transaction(async()=>{
    const user=await users.exists({_id:input.userId,accountStatus:'active'});
    ensure(user,404,'Active user not found');
    if(input.enrollmentId) ensure(await enrollments.exists({_id:input.enrollmentId,userId:input.userId}),404,'Related internship not found');
    const notice=await notifications.create({
      userId:input.userId,title:input.subject,body:input.content,popup:true,
      href:input.enrollmentId?tracking(input.enrollmentId):undefined,
    });
    await audit(req.account._id,input.clarification?'application.clarification':'notification.send',notice._id);
    return notice;
  });
  send(res,entry,201);
});
adminCommunication.post('/announcements',async(req,res)=>{
  const input=z.object({domainId:oid.optional(),title:string(1,150),body:string(1,4000)}).strict().parse(req.body);
  if(input.domainId) ensure(await domains.exists({_id:input.domainId}),404,'Domain not found');
  const announcement=await transaction(async()=>{
    const row=await announcements.create({...input,actorId:req.account._id});
    const source=input.domainId
      ? enrollments.aggregate([{$match:{domainId:new enrollments.base.Types.ObjectId(input.domainId),applicationStatus:'approved'}},{$group:{_id:'$userId'}}]).cursor({batchSize:250})
      : users.find({accountStatus:'active'}).select('_id').lean().cursor({batchSize:250});
    let batch:Record<string,unknown>[]=[];
    let recipients=0;
    for await(const user of source){
      batch.push({userId:user._id,title:input.title,body:input.body,popup:true});
      recipients++;
      if(batch.length===250){await notifications.insertMany(batch);batch=[];}
    }
    if(batch.length) await notifications.insertMany(batch);
    await audit(req.account._id,'announcement.send',row._id);
    return {id:row._id,recipients};
  });
  send(res,announcement,201);
});
