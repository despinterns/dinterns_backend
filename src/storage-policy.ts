import {settings} from './models.js';

function rule(collections:string[],name:string,scope:string,days:number,min=1,max=3650){
  return {collections,name,scope,days,min,max,optional:days===0};
}
export const rules={
  read:rule(['notifications'],'Read notifications','After being read. MongoDB also expires these at 30 days.',15,1,30),
  unread:rule(['notifications'],'Unread notifications','After delivery, while still unread.',30),
  sent:rule(['email_outbox'],'Sent email queue','After the last delivery update. Inbox conversations have their own schedule.',30),
  failed:rule(['email_outbox'],'Failed email queue','After the last failure. Pending messages stay in the queue.',30),
  mail:rule(['support_mail_messages','support_mail_threads'],'Support mail','Since the latest message. Includes unread threads and replies. Stars protect the whole thread.',30),
  tickets:rule(['support_tickets','support_screenshots','conversations','messages'],'Closed tickets','After closure. Includes linked chats and screenshots. Open tickets are kept.',60,8),
  exams:rule(['exam_attempts'],'Exam question copies and answers','After submission. Only the question and answer fields are cleared. Scores and certificates stay.',90),
  updates:rule(['site_updates'],'Expired promotions','After expiry. Includes drafts and associated images.',7),
  tasks:rule(['employee_tasks'],'Completed employee tasks','After completion. Removes task history and changes historical task counts.',0),
  announcements:rule(['announcements'],'Notification announcements','After creation. Delivered notifications use their own schedule.',0),
  routine:rule(['audit_logs'],'Routine activity logs','After creation. Only notification sends, announcements and support mail reply logs. Other audit events stay.',0,7),
  backup:rule(['students'],'Old lab workspace backups','After migration (last student update for older backups). Only the previous workspace is cleared. Current code and awards stay.',0,7),
};
export type RuleKey=keyof typeof rules;
export const keys=Object.keys(rules) as RuleKey[];
export const validDays=(key:RuleKey,n:number)=>{
  const rule=rules[key];
  return Number.isInteger(n)&&((rule.optional&&n===0)||(n>=rule.min&&n<=rule.max));
};
export async function retentionDays(){
  const row=await settings.findOne({key:'main'}).select('storageDays supportMailDays').lean();
  const days={} as Record<RuleKey,number>;
  for(const key of keys){
    const value=key==='mail'?row?.supportMailDays:row?.storageDays?.[key];
    days[key]=validDays(key,value)?value:rules[key].days;
  }
  return days;
}

export const fixed:Record<string,string>={
  certificate_versions:'Current version retained. Only the previous version is kept for 15 days after replacement.',
  sessions:'Expires per session. 1 day for standard sessions, configured duration for remembered logins.',
  email_otps:'Expires in 10 minutes. Verified grants expire in 5 minutes.',
  used_signup_challenges:'5 minutes after use.',
  linkedin_states:'10 minutes after creation.',
  broadcast_requests:'90 days after creation.',
  removed_mail_ids:'35 days after deletion. Only a fingerprint is kept.',
  certificate_promos:'At the expiry set for each promo.',
  certificate_promo_redemptions:'At the recorded expiry, when set.',
  employee_payout_history:'Latest 7 entries per employee.',
  internship_enrollments:'Expired internships have a 3-day reapply window before cleanup.',
  internship_submissions:'Removed with the related internship on expiry cleanup.',
  student_portfolios:'Free portfolios have a 90-day inactivity period and 72-hour reactivation window.',
  coordinator_applications:'Role expiry and removal follow coordinator policy.',
  portfolio_asset_jobs:'Removed once file cleanup succeeds.',
  update_image_jobs:'Removed once image cleanup succeeds.',
  lab_deletion_jobs:'Removed once lab data cleanup succeeds.',
  recovery_codes:'Obsolete codes after 30 days.',
};
