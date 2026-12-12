import {portfolioPayments,portfolios,transaction,users} from './models.js';
import {audit,ensure,notify} from './http.js';
import {freeDeadline,portfolioPaidProduct,portfolioState,portfolioViolations,yearsAfter,type PortfolioContent,type PortfolioTerm} from './portfolio-policy.js';

type Capture={id:string;order_id:string;amount:number;currency:string;status:string;amount_refunded?:number};
type PaidPortfolio=PortfolioTerm&{_id:unknown;paidPaymentId?:unknown;published:boolean;content:PortfolioContent};

export async function settlePortfolioPayment(row:Record<string,any>,payment:Capture,_eventId:string,actorId?:string){
  await transaction(async()=>{
    const current=await portfolioPayments.findById(row._id);
    ensure(current,404,'Portfolio payment record not found');
    ensure(current.gatewayOrderId===payment.order_id&&current.amountInPaise===payment.amount&&
      payment.amount===portfolioPaidProduct.amountInPaise&&payment.currency==='INR',409,'Payment details do not match the portfolio order');
    if(current.status==='refunded'||(current.gatewayPaymentId&&current.gatewayPaymentId!==payment.id))return;
    const now=new Date();
    const refund=payment.status==='refunded'?current.amountInPaise:payment.amount_refunded??0;
    if(refund>(current.refundAmount??0)){
      const full=refund===current.amountInPaise;
      await portfolioPayments.updateOne({_id:current._id},{$set:{
        refundAmount:refund,refundedAt:now,...(full?{status:'refunded',active:false,gatewayPaymentId:payment.id}:{}),
      }});
      if(full){
        const granted=await portfolios.findOne({_id:current.portfolioId,paidPaymentId:current._id}).lean<PaidPortfolio>();
        if(granted){
          const tier=granted.internshipClaim?.until&&granted.internshipClaim.until>now?'internship':'free';
          const published=granted.published&&!portfolioViolations(granted.content,tier).length;
          await portfolios.updateOne({_id:granted._id,paidPaymentId:current._id},{$set:{
            tier,published,...(tier==='free'?{lastOwnerAt:now,freeDeadline:freeDeadline(now)}:{}),
          },$unset:{paidUntil:1,paidPaymentId:1,paidTestMode:1,freeNotifiedFor:1},$inc:{revision:1}});
          await notify(current.userId,'Portfolio payment refunded','No Restriction access from this payment has ended. Your saved portfolio is available in your dashboard.','/student/portfolio');
        }
      }
      await audit(actorId??current.userId,'portfolio.payment_refund',current._id,{refundAmount:refund});
      return;
    }
    if(['paid','needs_review'].includes(current.status))return;
    if(payment.status==='failed'){
      await portfolioPayments.updateOne({_id:current._id},{$set:{status:'failed',active:false}});
      return;
    }
    if(payment.status==='authorized'){
      if(current.active)await portfolioPayments.updateOne({_id:current._id},{$set:{status:'pending'}});
      return;
    }
    if(payment.status!=='captured')return;

    const profile=await portfolios.findOne({_id:current.portfolioId,userId:current.userId}).lean<PaidPortfolio>();
    const account=await users.findOne({_id:current.userId,accountStatus:'active'}).select('role').lean();
    const alreadyPaid=profile&&portfolioState(profile,now).tier==='paid'&&portfolioState(profile,now).status==='active';
    if(!profile||account?.role!=='student'||alreadyPaid){
      await portfolioPayments.updateOne({_id:current._id},{$set:{
        status:'needs_review',active:false,verifiedAt:now,gatewayPaymentId:payment.id,
      }});
      await audit(actorId??current.userId,'portfolio.payment_needs_review',current._id,{gatewayPaymentId:payment.id});
      return;
    }
    const accessUntil=yearsAfter(now,portfolioPaidProduct.years);
    await portfolios.updateOne({_id:profile._id},{$set:{
      tier:'paid',paidUntil:accessUntil,paidPaymentId:current._id,paidTestMode:current.testMode,
    },$unset:{freeDeadline:1,freeNotifiedFor:1},$inc:{revision:1}});
    await portfolioPayments.updateOne({_id:current._id},{$set:{
      status:'paid',active:false,verifiedAt:now,gatewayPaymentId:payment.id,accessUntil,
    }});
    await notify(current.userId,'Portfolio upgrade verified','Your No Restriction portfolio plan is active for three years.','/student/portfolio');
    await audit(actorId??current.userId,'portfolio.payment_verified',current._id,{gatewayPaymentId:payment.id});
  });
}
export function portfolioPaymentView(row:Record<string,any>){
  const {_id,status,amountInPaise,currency,accessUntil,testMode}=row;
  return {_id,status,amountInPaise,currency,accessUntil,testMode};
}
