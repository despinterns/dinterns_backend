import {createRequire} from 'node:module';
import PDFDocument from 'pdfkit';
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
function pdfBuffer(pdf:PDFKit.PDFDocument){
  const buffers:Buffer[]=[];
  return new Promise<Buffer>((resolve,reject)=>{
    pdf.on('data',(part:Buffer)=>buffers.push(part));
    pdf.once('end',()=>resolve(Buffer.concat(buffers)));
    pdf.once('error',reject);
  });
}

type DocumentLink={url:string;x:number;y:number;width:number;height:number};

async function renderLetter(asset:string,write:(pdf:PDFKit.PDFDocument)=>DocumentLink[]|void,certificateId?:string){
  const template=await TemplatePdf.load(await readFile(new URL('../assets/'+asset,import.meta.url)));
  const page=template.getPage(0);
  const pdf=new PDFDocument({size:[page.getWidth(),page.getHeight()],margin:0});
  const output=pdfBuffer(pdf);
  const links=write(pdf);
  pdf.end();
  const [overlay]=await template.embedPdf(await output);
  page.drawPage(overlay);
  for(const link of links??[])addDocumentLink(template,link);
  if(certificateId)addVerificationLink(template,certificateId);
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

function addVerificationLink(template:TemplatePdf,certificateId:string){
  const width=template.getPage(0).getWidth();
  const verificationUrl=new URL('/verify-certificate',config.PUBLIC_SITE_URL);
  verificationUrl.searchParams.set('id',certificateId);
  addDocumentLink(template,{url:verificationUrl.href,x:width/2-125,y:523,width:250,height:14});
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
      {label:'Contact: contact@dinterns.online',url:'mailto:contact@dinterns.online'},
      {label:'Support: support@dinterns.online',url:'mailto:support@dinterns.online'},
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

const certificateTemplate=new URL('../assets/internship-certificate-template.pdf',import.meta.url);

export function examCertificatePdf(data:DocumentInfo){
  return renderLetter('examination-certificate-template.pdf',pdf=>{
    const center=(value:string,x:number,y:number,width:number,size:number,color:string)=>{
      pdf.fillColor(color);
      writeName(pdf,value,x-width/2,y,width,size,true);
    };
    center(data.candidateName,pdf.page.width/2,218,455,28,'#0066CC');
    pdf.font('Helvetica').fontSize(11).fillColor(letterInk).text(
      'for successfully completing the DInterns skill certification examination.',120,281,{width:602,align:'center'},
    );
    const fields=[['EXAMINATION',data.examName],['COMPLETED ON',usDateText(data.completedAt)],['VERIFY CERTIFICATE',new URL(config.PUBLIC_SITE_URL).hostname]];
    fields.forEach(([label,value],index)=>{
      const x=235+index*186;
      center(label,x,357,157,7.2,'#526785');
      center(value,x,371,157,9.4,letterNavy);
    });
    center(usDateText(data.issueDate),175,480,164,10.8,letterNavy);
    center('Certificate ID: '+data.certificateId,pdf.page.width/2,524,250,7.8,'#526785');
  },data.certificateId);
}

function certificateDuration(start:Date,end:Date){
  const days=Math.round((end.getTime()-start.getTime())/86_400_000);
  if(days>=28&&days<=31)return 'One Month';
  if(days>0&&days%7===0)return (days/7)+' '+(days===7?'Week':'Weeks');
  return days+' '+(days===1?'Day':'Days');
}

export async function certificatePdf(data:DocumentInfo){
  const template=await TemplatePdf.load(await readFile(certificateTemplate));
  const page=template.getPage(0);
  const {width,height}=page.getSize();
  const fields=new PDFDocument({size:[width,height],margin:0});
  const rendered=pdfBuffer(fields);

  function center(text:string,centerX:number,y:number,maxWidth:number,size:number,font:string,color:string){
    fields.font(font).fontSize(size).fillColor(color);
    const fittedSize=Math.min(size,size*maxWidth/Math.max(1,fields.widthOfString(text)));
    fields.fontSize(fittedSize);
    fields.text(text,centerX-fields.widthOfString(text)/2,y,{lineBreak:false,baseline:'alphabetic'});
  }

  const navy='#0A2B6E';
  const blue='#0066CC';
  const role=data.domainName;
  const duration=certificateDuration(data.startDate,data.endDate);
  const dateRange=dateText(data.startDate)+' – '+dateText(data.endDate);
  const issueDate=usDateText(data.issueDate);
  if(/^[A-Za-z .’'\-]+$/.test(data.candidateName)){
    center(data.candidateName,width/2,247,455,28,'Times-BoldItalic',blue);
  }else{
    fields.fillColor(blue);
    writeName(fields,data.candidateName,(width-455)/2,219,455,26,true);
  }

  fields.font('Helvetica').fontSize(10.6).fillColor('#1E293B').text(
    'for the successful completion of the '+role+' internship at Dinterns, from '+dateRange+
    '. We sincerely appreciate their dedication, professionalism, and valuable contributions throughout the program.',
    124,277,{width:width-248,align:'center',lineGap:2},
  );
  center(role,247,380,145,9.3,'Helvetica-Bold',navy);
  center(duration,width/2,380,145,9.3,'Helvetica-Bold',navy);
  const performance=data.performance==='Good'||data.performance==='Excellent'?data.performance:'Not rated';
  center(performance,595,380,145,9.3,'Helvetica-Bold',navy);
  center(issueDate,175,491,164,10.8,'Helvetica-Bold',navy);
  center('Certificate ID: '+data.certificateId,width/2,532,210,7.8,'Helvetica','#64748B');
  fields.end();

  const [overlay]=await template.embedPdf(await rendered);
  page.drawPage(overlay);
  if(data.certificateId!=='SAMPLE')addVerificationLink(template,data.certificateId);
  return Buffer.from(await template.save());
}
export function servePdf(req:Request,res:Response,bytes:Buffer,filename:string){
  noStore(res);
  res.set({'Content-Type':'application/pdf','Content-Disposition':(req.query.view==='1'?'inline':'attachment')+'; filename="'+filename+'.pdf"'});
  res.send(bytes);
}
