import {createHmac} from 'node:crypto';
import {config} from './config.js';
import {queueAddressMail,queueMail} from './email.js';
import {ensure,notify} from './http.js';
import {supportScreenshots,tickets,transaction} from './models.js';

export const ticketDay=86_400_000;
type Ticket=Record<string,any>;
export const guestProof=(row:Ticket)=>createHmac('sha256',config.JWT_SECRET)
  .update('support-guest:'+row._id+':'+row.email).digest('hex');
const ticketUrl=(row:Ticket)=>row.userId?'/student/support?record='+row._id:
  '/contact#ticket='+row._id+'.'+guestProof(row);
export const deadlineText=(date:Date)=>date.toLocaleString('en-IN',{
  timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'})+' IST';
export const reopenUntil=(row:Ticket)=>new Date(new Date(row.closedAt??row.updatedAt).getTime()+7*ticketDay);
export const overdue=(row:Ticket,now=new Date())=>row.status==='Awaiting Student Reply'&&row.autoCloseAt&&row.autoCloseAt<=now;

export async function ticketNotice(row:Ticket,lines:string[],sender:'support'|'info'='support',formatReply=false){
  const subject='Reply to DInterns ticket '+row.ticketId;
  const href=ticketUrl(row);
  lines=[...lines,'Ticket reference: '+row.ticketId];
  const action=row.status==='Closed'&&!row.reopenBlocked?'Review or reopen ticket':'View Support Ticket';
  if(row.userId){
    await notify(row.userId,row.status==='Closed'?'Support ticket closed':'Support ticket reply',row.subject,href);
    await queueMail(row.userId,sender,subject,{lines,href,action,formatReply},sender==='info'?'ticketInfo':'support');
  }else{
    await queueAddressMail(row.email,sender,subject,{name:row.studentName,formatReply,lines:[...lines,
      'Use this private link to follow up. Do not forward it to anyone else.'],href,action},sender==='info'?'ticketInfo':'support');
  }
}
export const closedText=(row:Ticket)=>row.reopenBlocked?'This ticket is closed and cannot be reopened. Please submit a new request if you still need help.':'This ticket is closed. If you still need help, reopen it before '+deadlineText(reopenUntil(row))+'.';

export async function reopen(row:Ticket){
  ensure(row.status==='Closed'&&!row.reopenBlocked&&Date.now()<reopenUntil(row).getTime(),409,'This ticket cannot be reopened. Please submit a new request.');
  await tickets.updateOne({_id:row._id},{$set:{status:'Open'},$unset:{closedAt:1,autoCloseAt:1,autoCloseStartedAt:1}});
  await supportScreenshots.updateMany({ticketId:row._id,deleting:{$ne:true}},{$unset:{deleteAfter:1}});
}

export async function closeDueTickets(now=new Date(),id?:string){
  const due={status:'Awaiting Student Reply',autoCloseAt:{$lte:now},...(id?{_id:id}:{})};
  const rows=await tickets.find(due).sort({autoCloseAt:1}).limit(100).select('_id').lean();
  for(const {_id} of rows){
    await transaction(async()=>{
      // Recheck after any concurrent reply and date closure from the actual deadline.
      const ticket=await tickets.findOne({...due,_id});
      if(!ticket)return;
      ticket.status='Closed';
      ticket.closedAt=ticket.autoCloseAt;
      ticket.autoCloseAt=undefined;
      ticket.autoCloseStartedAt=undefined;
      await ticket.save();
      await ticketNotice(ticket,[ticket.subject,'We didn’t receive a reply by the deadline.',closedText(ticket)]);
    });
  }
}
export function startTicketWorker(){
  let running=false;
  async function run(){
    if(running)return;
    running=true;
    try{await closeDueTickets();}
    catch{console.error('Support ticket closure sweep failed');}
    finally{running=false;}
  }
  const timer=setInterval(run,60_000);
  timer.unref();
  void run();
  return ()=>clearInterval(timer);
}
