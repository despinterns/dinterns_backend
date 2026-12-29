import {createRequire} from 'node:module';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import {readFile} from 'node:fs/promises';
import {PDFDocument as TemplatePdf,PDFName,PDFString} from 'pdf-lib';
import {config} from './config.js';
import {noStore} from './http.js';
import type {Request,Response} from 'express';

type DocumentInfo = Record<string, any>;
const dateText=(date:Date)=>new Intl.DateTimeFormat('en-IN',{dateStyle:'long',timeZone:'UTC'}).format(date);
const require=createRequire(import.meta.url);
const fonts={
  latin:require.resolve('@fontsource/noto-sans/files/noto-sans-latin-700-normal.woff'),
  latinExtended:require.resolve('@fontsource/noto-sans/files/noto-sans-latin-ext-700-normal.woff'),
  devanagari:require.resolve('@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-700-normal.woff'),
  greek:require.resolve('@fontsource/noto-sans/files/noto-sans-greek-700-normal.woff'),
  cyrillic:require.resolve('@fontsource/noto-sans/files/noto-sans-cyrillic-700-normal.woff'),
};
function nameParts(name:string){
  return name.normalize('NFC').split(/(\s+|[ .’'\-]+)/u).filter(Boolean).map(text=>({text,font:
    /\p{Script=Devanagari}/u.test(text)?fonts.devanagari:
    /\p{Script=Greek}/u.test(text)?fonts.greek:
    /\p{Script=Cyrillic}/u.test(text)?fonts.cyrillic:
    /[\u0100-\u024F]/u.test(text)?fonts.latinExtended:fonts.latin,
  }));
}
function writeName(pdf:PDFKit.PDFDocument,name:string,x:number,y:number,width:number,size:number,center=false){
  const parts=nameParts(name);
  const measure=(fontSize:number)=>parts.reduce((total,part)=>total+pdf.font(part.font).fontSize(fontSize).widthOfString(part.text),0);
  const original=measure(size);
  const actual=Math.min(size,size*width/Math.max(1,original));
  let cursor=center?x+(width-measure(actual))/2:x;
  for(const {font,text} of parts){
  pdf.font(font).fontSize(actual).text(text,cursor,y,{lineBreak:false});
    cursor+=pdf.widthOfString(text);
  }
}
export function pdfBuffer(pdf:PDFKit.PDFDocument){
  const buffers:Buffer[]=[];
  return new Promise<Buffer>((resolve,reject)=>{
    pdf.on('data',(part:Buffer)=>buffers.push(part));
    pdf.once('end',()=>resolve(Buffer.concat(buffers)));
    pdf.once('error',reject);
  });
}

export function labCertificatePdf(award:{name:string;domain:string;issuedAt:Date;durationMinutes?:number;certificateId?:string}){
  const {certificateId,durationMinutes}=award;
  const hours=Math.floor((durationMinutes??0)/60),minutes=(durationMinutes??0)%60;
  const duration=durationMinutes===undefined?'Unavailable':[
    hours?hours+(hours===1?' hour':' hours'):'',
    minutes?minutes+(minutes===1?' minute':' minutes'):'',
  ].filter(Boolean).join(' ');
  const date=new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'Asia/Kolkata'}).format(award.issuedAt);
  if(certificateId){
    return renderLetter('virtual-lab-verified-certificate-template.pdf',pdf=>{
      const middle=pdf.page.width/2;
      certificateCenter(pdf,'VIRTUAL LAB COMPLETION AWARD',middle,125,182,8,'Helvetica-Bold',letterNavy,0.8);
      certificateName(pdf,award.name);
      certificateBody(pdf,'for successfully completing the Senior Developer track of the DInterns Virtual Lab in '+award.domain+'.\n'+
        'This credential recognizes the ability to translate project requirements into practical deliverables, apply domain-specific techniques, '+
        'and troubleshoot and refine solutions through guided, progressively challenging assignments.',275);
      certificateCenter(pdf,'LAB DOMAIN',247,365,145,7.2,'Helvetica','#526785',0.8);
      certificateCenter(pdf,'LEVEL',595,365,145,7.2,'Helvetica','#526785',0.8);
      pdf.fillColor(letterNavy);
      writeName(pdf,award.domain,174.5,370,145,9.3,true);
      certificateCenter(pdf,duration,middle,380,145,9.3,'Helvetica-Bold',letterNavy);
      certificateCenter(pdf,'Senior Developer',595,380,145,9.3,'Helvetica-Bold',letterNavy);
      return certificateFooter(pdf,certificateId,date,76);
    });
  }

  return renderLetter('virtual-lab-certificate-template.pdf',pdf=>{
    const middle=pdf.page.width/2;
    pdf.fillColor('#0765c5');
    writeName(pdf,award.name,180,269,482,33,true);
    certificateCenter(pdf,'For successfully completing the Junior Developer level of the DInterns Virtual Lab in',middle,331,640,12.5,'Helvetica',letterInk);
    pdf.fillColor(letterNavy);
    writeName(pdf,award.domain,76,339,690,15,true);

    const fields=[['LAB PROGRAM','DInterns Virtual Lab'],['LAB DURATION',duration],['LAB STATUS','Junior Completed']];
    for(const [index,[label,value]] of fields.entries()){
      const x=[276.5,418.5,566.5][index];
      certificateCenter(pdf,label,x,391,121,8,'Helvetica','#415575');
      certificateCenter(pdf,value,x,402,121,10,'Helvetica-Bold',letterNavy);
    }
    certificateCenter(pdf,'During the lab, the learner applied core concepts to guided practical assignments,',middle,433,610,11.5,'Helvetica',letterInk);
    certificateCenter(pdf,'worked through technical problems, and refined their solutions through troubleshooting.',middle,450,610,11.5,'Helvetica',letterInk);

    certificateCenter(pdf,date,203,523,170,10,'Helvetica-Bold',letterNavy);
    certificateCenter(pdf,'Junior completion certificate \u00b7 Non-verifiable',middle,555,252,8,'Helvetica',letterNavy);
  });
}

type DocumentLink={url:string;x:number;y:number;width:number;height:number};

async function renderLetter(asset:string,write:(pdf:PDFKit.PDFDocument)=>DocumentLink[]|void){
  const template=await TemplatePdf.load(await readFile(new URL('../assets/'+asset,import.meta.url)));
  const page=template.getPage(0);
  const pdf=new PDFDocument({size:[page.getWidth(),page.getHeight()],margin:0});
  const output=pdfBuffer(pdf);
  const links=write(pdf);
  pdf.end();
  const [overlay]=await template.embedPdf(await output);
  page.drawPage(overlay);
  for(const link of links??[])addDocumentLink(template,link);
  return Buffer.from(await template.save());
}

function addDocumentLink(template:TemplatePdf,{url,x,y,width,height}:DocumentLink){
  const page=template.getPage(0),pageHeight=page.getHeight();
  const link=template.context.obj({
    Type:PDFName.of('Annot'),Subtype:PDFName.of('Link'),Rect:[x,pageHeight-y-height,x+width,pageHeight-y],
    Border:[0,0,0],A:{S:PDFName.of('URI'),URI:PDFString.of(url)},
  });
  page.node.addAnnot(template.context.register(link));
}

const letterRole=(domain:string)=>domain.replace(/\s+(internship|intern)$/i,'')+' Intern';
const usDateText=(date:Date)=>new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeZone:'UTC'}).format(date);
const letterInk='#101A2A',letterNavy='#0A2B6E';
function letterParagraph(pdf:PDFKit.PDFDocument,x:number,y:number,width:number,size:number,...parts:(string|{name:string})[]){
  const runs=parts.flatMap(part=>typeof part==='string'?[{text:part,font:'Helvetica'}]:nameParts(part.name));
  pdf.fillColor(letterInk).fontSize(size);
  runs.forEach(({text,font},index)=>{
    pdf.font(font);
    if(index===0)pdf.text(text,x,y+size*0.8,{width,lineGap:3,baseline:'alphabetic',continued:runs.length>1});
    else pdf.text(text,{continued:index<runs.length-1});
  });
}

export function offerPdf(data:DocumentInfo){
  return renderLetter('offer-letter-template.pdf',pdf=>{
    const role=letterRole(data.domainName);
    const softwareEngineering=role.toLowerCase()==='software engineering intern';
    const field=softwareEngineering?'software development':'the field';
    const technologies=softwareEngineering?'modern web and software development technologies':'your field';
    const duration=certificateDuration(data.startDate,data.endDate).toLowerCase().replace(' ','-').replace(/s$/,'');
    pdf.fillColor(letterInk);
    writeName(pdf,data.candidateName,54,195,487,11);
    pdf.font('Helvetica-Bold').fontSize(10.8).fillColor(letterNavy)
      .text(data.studentInternshipId,310,181,{width:231,align:'right'});
    pdf.fillColor(letterInk);
    writeName(pdf,'Dear '+data.candidateName+',',54,256,487,10.8);
    letterParagraph(pdf,54,282,487,10.6,'We are pleased to welcome you as a ',{name:role},
      ' at Dinterns. Your enthusiasm for '+field+' and commitment to learning make you a valuable addition to our team.');
    letterParagraph(pdf,54,341,487,10.6,'During the internship period, you will have the opportunity to work on real-world projects, enhance your technical skills, and gain practical experience in '+technologies+'.');
    letterParagraph(pdf,54,400,487,10.6,'We are confident that this '+duration+' internship experience will contribute significantly to your professional growth.');
    letterParagraph(pdf,54,443,487,10.6,'We look forward to your contributions and wish you a successful and rewarding internship journey with Dinterns. Welcome to the team!');
    pdf.font('Helvetica-Bold').fontSize(10.6).fillColor(letterNavy)
      .text('Internship dates: '+dateText(data.startDate)+' – '+dateText(data.endDate),54,494,{width:487});
    pdf.font('Helvetica').fontSize(9).fillColor('#526785').text('Issued '+dateText(data.issueDate),54,512,{width:487});
    const footer=[
      {label:'https://dinterns.online',url:'https://dinterns.online'},
      {label:'Contact: contact@'+config.MAIL_DOMAIN,url:'mailto:contact@'+config.MAIL_DOMAIN},
      {label:'Support: support@'+config.MAIL_DOMAIN,url:'mailto:support@'+config.MAIL_DOMAIN},
    ];
    pdf.font('Helvetica').fontSize(9);
    const separator='  |  ',gap=pdf.widthOfString(separator),y=750;
    const totalWidth=pdf.widthOfString(footer.map(({label})=>label).join(separator));
    let x=(pdf.page.width-totalWidth)/2;
    return footer.map(({label,url},index)=>{
      const width=pdf.widthOfString(label);
      pdf.fillColor(letterNavy).text(label,x,y,{lineBreak:false});
      const link={url,x,y,width,height:12};
      x+=width;
      if(index<footer.length-1){
        pdf.fillColor('#526785').text(separator,x,y,{lineBreak:false});
        x+=gap;
      }
      return link;
    });
  });
}

export function recommendationPdf(data:DocumentInfo){
  return renderLetter('recommendation-letter-template.pdf',pdf=>{
    const role=letterRole(data.domainName),name={name:data.candidateName};
    pdf.font('Helvetica').fontSize(8.5).fillColor(letterNavy)
      .text('Student Internship ID: '+data.certificateId,336,114,{width:207,align:'right'})
      .text('Date: '+usDateText(data.issueDate),336,126,{width:207,align:'right'});
    pdf.fillColor('#0066CC');
    writeName(pdf,'Subject: Strong Recommendation for '+data.candidateName+' — '+role,55,182,501,10.2);
    letterParagraph(pdf,55,214,501,10,'It is with great pleasure that I recommend ',name,', who worked with Dinterns as a ',{name:role},
      ' from '+usDateText(data.startDate)+' to '+usDateText(data.endDate)+'. Throughout their internship, they demonstrated analytical thinking, professionalism, and a strong sense of ownership.');
    letterParagraph(pdf,55,285,501,10,'During the internship, ',name,
      ' completed projects in their internship domain and submitted them for evaluation. Their work was approved, reflecting their commitment to applying what they learned and delivering practical solutions.');
    letterParagraph(pdf,55,459,501,10,'Beyond technical execution, ',name,
      ' showed professionalism and a willingness to learn throughout the internship. They approached their work with curiosity and a commitment to improving their skills.');
    letterParagraph(pdf,55,514,501,10,'I wholeheartedly endorse ',name,
      ' for any academic program or professional role they choose to pursue. I am confident they will continue to excel and add value to the organizations they join.');
    pdf.font('Helvetica').fontSize(8.8).fillColor('#526785').text(new URL(config.PUBLIC_SITE_URL).hostname,55,784);
    pdf.fontSize(8).text('Student Internship ID: '+data.certificateId+'  •  Page 1 of 1',320,814,{width:233,align:'right'});
  });
}

const certificateBlue='#0066CC';
function certificateVerificationUrl(id:string){
  const url=new URL('/verify-certificate',config.PUBLIC_SITE_URL);
  if(id!=='SAMPLE')url.searchParams.set('id',id);
  return url;
}

function certificateCenter(pdf:PDFKit.PDFDocument,text:string,x:number,y:number,width:number,size:number,font:string,color:string,characterSpacing=0){
  pdf.font(font).fontSize(size).fillColor(color);
  const options={lineBreak:false,baseline:'alphabetic' as const,characterSpacing};
  const textWidth=pdf.widthOfString(text,options);
  if(textWidth>width)pdf.fontSize(size*width/textWidth);
  pdf.text(text,x-pdf.widthOfString(text,options)/2,y,options);
}

function certificateBody(pdf:PDFKit.PDFDocument,text:string,y:number){
  const width=pdf.page.width-252;
  const options={width,align:'center' as const,lineGap:2};
  pdf.font('Helvetica').fontSize(11).fillColor('#1E293B');
  for(let size=11;pdf.heightOfString(text,options)>65&&size>9;size-=0.5)pdf.fontSize(size-0.5);
  pdf.text(text,126,y,options);
}

function certificateName(pdf:PDFKit.PDFDocument,name:string){
  const width=455,x=(pdf.page.width-width)/2;
  pdf.fillColor(certificateBlue);
  if(!/^[A-Za-z .’'\-]+$/.test(name)){
    writeName(pdf,name,x,219,width,26,true);
    return;
  }
  pdf.font('Times-BoldItalic').fontSize(28);
  const fittedSize=Math.min(28,28*width/Math.max(1,pdf.widthOfString(name)));
  pdf.fontSize(fittedSize).text(name,(pdf.page.width-pdf.widthOfString(name))/2,247,{lineBreak:false,baseline:'alphabetic'});
}

function certificateFooter(pdf:PDFKit.PDFDocument,id:string,issueDateLabel:string,qrSize:number){
  const verification=certificateVerificationUrl(id);
  const url=verification.href;
  const x=88,y=501.5-qrSize/2,textX=x+qrSize+12;
  pdf.save();
  pdf.rect(88,499,174,35).fill('#FCFDFF');
  pdf.roundedRect(x,y,qrSize,qrSize,7).fillAndStroke('#FFFFFF','#C7D1DE');
  const {modules}=QRCode.create(url,{errorCorrectionLevel:'M'});
  const unit=(qrSize-2)/(modules.size+8);
  const inset=1+4*unit;
  for(let row=0;row<modules.size;row++){
    for(let column=0;column<modules.size;column++){
      if(modules.get(row,column))pdf.rect(x+inset+column*unit,y+inset+row*unit,unit,unit);
    }
  }
  pdf.fill(letterNavy).restore();

  pdf.font('Helvetica-Bold').fontSize(12).fillColor(letterNavy).text(issueDateLabel,textX,476,{lineBreak:false});
  pdf.font('Helvetica').fontSize(9).fillColor(letterInk).text('Date of Issue  •  Delhi, India',textX,496,{lineBreak:false});
  const label='Verify: '+verification.origin+verification.pathname;
  pdf.fontSize(7.5).fillColor(certificateBlue);
  const labelWidth=pdf.widthOfString(label);
  pdf.text(label,textX,516,{lineBreak:false});
  pdf.save().strokeColor(certificateBlue).lineWidth(0.4).moveTo(textX,524.5).lineTo(textX+labelWidth,524.5).stroke().restore();
  pdf.fontSize(7.8).fillColor('#526785');
  const idLabel='Certificate ID: '+id;
  const idWidth=pdf.widthOfString(idLabel);
  const idX=(pdf.page.width-idWidth)/2;
  pdf.text(idLabel,idX,525,{lineBreak:false});

  return [
    {url,x,y,width:qrSize,height:qrSize},
    {url,x:textX,y:513,width:labelWidth,height:14},
    {url,x:idX,y:522,width:idWidth,height:14},
  ];
}

export function examCertificatePdf(data:DocumentInfo){
  return renderLetter('examination-certificate-template.pdf',pdf=>{
    const center=(value:string,x:number,y:number,width:number,size:number,color:string)=>{
      pdf.fillColor(color);
      writeName(pdf,value,x-width/2,y,width,size,true);
    };
    certificateName(pdf,data.candidateName);
    certificateBody(pdf,'for successfully completing the DInterns skill certification examination in '+data.examName+'.\n'+
      "This credential recognizes the candidate's understanding of core concepts, ability to interpret technical questions, "+
      'and application of subject knowledge to problem-solving scenarios.',278);
    const fields=[['EXAMINATION',data.examName],['COMPLETED ON',usDateText(data.completedAt)],['VERIFY CERTIFICATE',new URL(config.PUBLIC_SITE_URL).hostname]];
    fields.forEach(([label,value],index)=>{
      const x=235+index*186;
      center(label,x,357,157,7.2,'#526785');
      center(value,x,371,157,9.4,letterNavy);
    });
    return [...certificateFooter(pdf,data.certificateId,usDateText(data.issueDate),82),
      {url:certificateVerificationUrl(data.certificateId).href,x:521,y:352,width:171,height:38}];
  });
}

function certificateDuration(start:Date,end:Date){
  const days=Math.round((end.getTime()-start.getTime())/86_400_000);
  if(days>=28&&days<=31)return 'One Month';
  if(days>0&&days%7===0)return (days/7)+' '+(days===7?'Week':'Weeks');
  return days+' '+(days===1?'Day':'Days');
}

export function certificatePdf(data:DocumentInfo){
  return renderLetter('internship-certificate-template.pdf',pdf=>{
    const width=pdf.page.width;
    certificateName(pdf,data.candidateName);

    const start=dateText(data.startDate);
    const dateRange=(data.startDate.getUTCFullYear()===data.endDate.getUTCFullYear()?start.replace(/ \d{4}$/,''):start)+' to '+dateText(data.endDate);
    certificateBody(pdf,'for successfully completing the '+data.domainName+' internship at DInterns, from '+dateRange+'.\n'+
      'We commend the intern for their outstanding dedication, strong willingness to learn consistently, and structured approach to technical problem-solving. '+
      'They applied domain concepts to practical projects and documented their deliverables with care and professionalism.',275);
    certificateCenter(pdf,data.domainName,247,380,145,9.3,'Helvetica-Bold',letterNavy);
    certificateCenter(pdf,certificateDuration(data.startDate,data.endDate),width/2,380,145,9.3,'Helvetica-Bold',letterNavy);
    const performance=data.performance==='Good'||data.performance==='Excellent'?data.performance:'Not rated';
    certificateCenter(pdf,performance,595,380,145,9.3,'Helvetica-Bold',letterNavy);
    return certificateFooter(pdf,data.certificateId,usDateText(data.issueDate),69);
  });
}
export function servePdf(req:Request,res:Response,bytes:Buffer,filename:string){
  noStore(res);
  res.set({'Content-Type':'application/pdf','Content-Disposition':(req.query.view==='1'?'inline':'attachment')+'; filename="'+filename+'.pdf"'});
  res.send(bytes);
}
