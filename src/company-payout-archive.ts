import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import {distributionReport,type PayoutReport} from './company-payout-report.js';
import {pdfBuffer} from './documents.js';

export const excelType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const workbookName=(month:string)=>'DInterns-Payout-'+month+'.xlsx';
export const payoutPdfName=(month:string)=>'DInterns-Payout-'+month;
function settlementTotals(report:PayoutReport):[string,number][]{
  const settlement=report.settlement;
  return settlement?[
    ['Bank settlements for sales month',settlement.received],['Settlement carry-forward',settlement.carryForward],
    ['Gross awaiting settlement at close',settlement.pendingGross],['Previous funding shortfall',settlement.priorShortfall],
    ['Funding shortfall',settlement.fundingShortfall],
  ]:[];
}

export async function payoutWorkbook(snapshot:PayoutReport){
  const report=distributionReport(snapshot);
  const workbook=new ExcelJS.Workbook();
  workbook.created=workbook.modified=new Date(report.month+'-01T00:00:00.000Z');
  const money='#,##0.00';
  const summary=workbook.addWorksheet('Monthly summary');
  const settlement=report.settlement;
  summary.addRows([
    ['Month (IST)',report.month],['Gross receipts',report.gross/100],['Refunds',report.refunds/100],
    ...(!settlement?[['Tax ('+(report.taxBps/100)+'%)',report.tax/100],['GST ('+(report.gstBps/100)+'%)',report.gst/100]]:[]),
    ...settlementTotals(report).map(([label,total])=>[label,total/100]),
    ['Company expenses',(report.expenseTotal??0)/100],['Net after deductions',report.net/100],['Coordinator commission reserved',report.coordinatorAllocation/100],
    ['Available for distribution',report.distributable/100],['Refund shortfall',report.refundShortfall/100],['Coordinator commission earned',report.coordinatorEarned/100],
    ['Coordinator reversals',report.coordinatorReversed/100],['Coordinator transfers recorded',report.coordinatorPaid/100],
    ['Coordinator funding shortfall',report.coordinatorShortfall/100],['Reserve',report.reserve/100],
  ]);
  summary.getColumn(1).width=38;
  summary.getColumn(2).width=18;
  summary.getColumn(2).numFmt=money;
  const revenue=workbook.addWorksheet('Revenue');
  revenue.addRow(['Source','Payments','Gross INR','Refunds INR','Net receipts INR','Tax INR','GST INR']);
  for(const row of report.revenue)revenue.addRow([row.kind,row.count,row.gross/100,row.refunds/100,row.total/100,row.tax/100,row.gst/100]);
  const allocations=workbook.addWorksheet('Payout allocations');
  const expenses=workbook.addWorksheet('Company expenses');
  expenses.addRow(['Expense date','Category','Note','Amount INR']);
  for(const row of report.expenses??[])expenses.addRow([row.date,row.category,row.note,row.amount/100]);
  expenses.getColumn(4).numFmt=money;
  const settlements=settlement?workbook.addWorksheet('Bank settlements'):null;
  if(settlements&&settlement){
    settlements.addRow(['Settlement ID','Bank UTR','Settled on (IST)','Sales month','Net allocated INR']);
    for(const row of settlement.entries)settlements.addRow([row.settlementId,row.utr,row.settledOn,row.salesMonth,row.amount/100]);
    settlements.getColumn(5).numFmt=money;
  }
  allocations.addRow(['Role','Recipient','UPI ID','Configured %','Effective %','Amount INR','Redirected INR','Transfer reference','Recorded at (UTC)','Status']);
  const paid=new Map(report.transfers.map(row=>[row.allocationId,row]));
  for(const row of report.rows){
    const transfer=paid.get(row.id);
    allocations.addRow([row.label,row.recipient,row.upiId,row.percentBps/100,row.effectiveBps/100,row.amount/100,
      row.redirected/100,transfer?.reference,transfer?.recordedAt,
      transfer?'Paid':row.upiId&&row.amount?'Outstanding':row.id==='coordinators'?'Coordinator ledger':row.redirected?'Redirected':'Allocated']);
  }
  for(const sheet of [revenue,allocations,expenses,...(settlements?[settlements]:[])]){
    sheet.views=[{state:'frozen',ySplit:1}];
    sheet.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};
    sheet.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF173558'}};
    sheet.columns.forEach((column,index)=>{column.width=index===0?31:23;});
  }
  expenses.getColumn(3).width=50;
  for(const index of [3,4,5,6,7])revenue.getColumn(index).numFmt=money;
  for(const index of [6,7])allocations.getColumn(index).numFmt=money;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

const amount=(paise:number)=>new Intl.NumberFormat('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}).format(paise/100);
const percent=(bps:number)=>(bps/100).toFixed(2)+'%';
const timestamp=new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'});

export async function payoutPdf(snapshot:PayoutReport){
  const report=distributionReport(snapshot);
  const pdf=new PDFDocument({size:'A4',layout:'landscape',margin:36,info:{
    Title:payoutPdfName(report.month),Author:'DInterns',CreationDate:new Date(report.month+'-01T00:00:00.000Z'),
  }});
  const output=pdfBuffer(pdf);
  const left=36,navy='#16345B',ink='#26364E',width=pdf.page.width-72;
  let y=0;
  let pageNo=0;
  function heading(continued=false){
    pageNo++;
    pdf.rect(left,36,width,58).fill(navy);
    pdf.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(20).text('DInterns  |  Monthly payout report',left+14,48);
    pdf.font('Helvetica').fontSize(9).text(report.month+'  •  INR  •  IST  •  Internal payout record  •  Page '+pageNo,left+14,75);
    y=112;
    if(continued)pdf.fillColor(ink);
  }
  function table(title:string,columns:{label:string;width:number}[],rows:string[][]){
    const tableWidth=columns.reduce((sum,column)=>sum+column.width,0);
    const limit=pdf.page.height-36;
    function row(cells:string[],header=false,alternate=false){
      pdf.font(header?'Helvetica-Bold':'Helvetica').fontSize(9);
      const height=Math.max(21,10+Math.max(...cells.map((cell,index)=>pdf.heightOfString(cell,{width:columns[index].width-12}))));
      if(!header&&y+height>limit){pdf.addPage();heading(true);section();}
      pdf.rect(left,y,tableWidth,height).fill(header?navy:alternate?'#EDF3FA':'#F8FAFD');
      pdf.fillColor(header?'#FFFFFF':ink).font(header?'Helvetica-Bold':'Helvetica').fontSize(9);
      let x=left;
      cells.forEach((cell,index)=>{
        pdf.text(cell,x+6,y+5,{width:columns[index].width-12,height:height-7});
        x+=columns[index].width;
      });
      y+=height;
    }
    function section(){
      pdf.fillColor(navy).font('Helvetica-Bold').fontSize(13).text(title,left,y);
      y+=22;
      row(columns.map(column=>column.label),true);
    }
    if(y+65>limit){pdf.addPage();heading(true);}
    section();
    rows.forEach((cells,index)=>row(cells,false,index%2===1));
    y+=16;
  }
  heading();
  table('Monthly summary',[{label:'Total',width:300},{label:'Amount (INR)',width:130}],[
    ['Gross receipts',amount(report.gross)],['Refunds',amount(report.refunds)],
    ...(!report.settlement?[['Tax ('+percent(report.taxBps)+')',amount(report.tax)],['GST ('+percent(report.gstBps)+')',amount(report.gst)]]:[]),
    ...settlementTotals(report).map(([label,total])=>[label,amount(total)]),
    ['Company expenses',amount(report.expenseTotal??0)],
    ['Net after deductions',amount(report.net)],['Coordinator commission reserved',amount(report.coordinatorAllocation)],
    ['Coordinator commission paid',amount(report.coordinatorPaid)],['Coordinator funding shortfall',amount(report.coordinatorShortfall)],
    ['Available for distribution',amount(report.distributable)],['Reserve',amount(report.reserve)],
  ]);
  table('Revenue by source',[
    {label:'Source',width:205},{label:'Payments',width:70},{label:'Gross',width:100},{label:'Refunds',width:100},
    {label:'Tax',width:85},{label:'GST',width:85},{label:'Net receipts',width:105},
  ],report.revenue.map(row=>[row.kind,String(row.count),amount(row.gross),amount(row.refunds),amount(row.tax),amount(row.gst),amount(row.total)]));
  if(report.expenses?.length)table('Company expenses',[
    {label:'Expense date',width:105},{label:'Category',width:175},{label:'Note',width:360},{label:'Amount (INR)',width:110},
  ],report.expenses.map(row=>[row.date,row.category,row.note,amount(row.amount)]));
  if(report.settlement?.entries.length)table('Bank settlements',[
    {label:'Settlement ID',width:175},{label:'Bank UTR',width:165},{label:'Settlement date (IST)',width:145},
    {label:'Sales month',width:120},{label:'Net allocated (INR)',width:145},
  ],report.settlement.entries.map(row=>[row.settlementId,row.utr,row.settledOn,row.salesMonth,amount(row.amount)]));
  const transfers=new Map(report.transfers.map(transfer=>[transfer.allocationId,transfer]));
  table('Distribution and recorded transfers',[
    {label:'Role / recipient',width:178},{label:'UPI ID',width:133},{label:'Effective share',width:80},
    {label:'Amount (INR)',width:90},{label:'Status',width:89},{label:'Transfer reference / recorded (IST)',width:180},
  ],report.rows.map(row=>{
    const transfer=transfers.get(row.id);
    return [[row.label,row.recipient].filter(Boolean).join(' / '),row.upiId??'—',percent(row.effectiveBps),amount(row.amount),
      transfer?'Paid':row.redirected?'Redirected':row.upiId&&row.amount?'Outstanding':'Allocated',
      transfer?transfer.reference+'\n'+timestamp.format(new Date(transfer.recordedAt)):'—'];
  }));
  pdf.end();
  return output;
}
