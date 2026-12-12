import {createRequire} from 'node:module';
import PDFDocument from 'pdfkit';
import {pdfBuffer} from './documents.js';
import type {Credential} from './portfolio-credentials.js';
import type {publicPortfolioFields} from './portfolio.js';

const require=createRequire(import.meta.url);
const navy='#0b245a',blue='#1658be',ink='#172642',muted='#4d6180';
const credentialLabels={internship:'Internship',lab:'Virtual Lab',exam:'Skill Exam'};
const issueDate=new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeZone:'Asia/Kolkata'});

type ExportOptions={
  site:string;
  profileLink?:string;
  resumeLink?:string;
  avatar?:Buffer;
  banner?:Buffer;
  certificates?:AsyncIterable<Credential>;
};

export async function portfolioPdf(profile:ReturnType<typeof publicPortfolioFields>,options:ExportOptions){
  const pdf=new PDFDocument({size:'A4',margins:{top:46,bottom:55,left:46,right:46},bufferPages:true,
    info:{Title:profile.name?profile.name+' | DInterns Portfolio':'DInterns Portfolio',Author:'DInterns'}});
  const result=pdfBuffer(pdf);
  const x=46,width=pdf.page.width-2*x;

  function font(value:string,size:number,color:string,bold=false){
    const weight=bold?700:400;
    const file=/\p{Script=Devanagari}/u.test(value)
      ?require.resolve('@fontsource/noto-sans-devanagari/files/noto-sans-devanagari-devanagari-'+weight+'-normal.woff')
      :require.resolve('@fontsource/noto-sans/files/noto-sans-latin-'+weight+'-normal.woff');
    pdf.font(file).fontSize(size).fillColor(color);
  }
  function write(value:string,size=10,color=ink,bold=false){
    font(value,size,color,bold);
    pdf.text(value,x,pdf.y,{width,lineGap:3});
  }
  function ensureSpace(height:number){
    if(pdf.y+height>pdf.page.height-55)pdf.addPage();
  }
  function heading(title:string){
    ensureSpace(64);
    pdf.moveDown(.55);
    write(title,15,navy,true);
    pdf.moveTo(x,pdf.y+1).lineTo(x+width,pdf.y+1).lineWidth(.65).stroke('#d9e5f6');
    pdf.y+=9;
  }
  function link(label:string,url:string){
    font(label,10,blue,true);
    pdf.text(label,x,pdf.y,{width,link:url,underline:true,lineGap:2});
  }
  function picture(bytes:Buffer|undefined,left:number,top:number,wide:number,high:number,radius:number){
    if(!bytes)return;
    pdf.save();
    try{
      pdf.roundedRect(left,top,wide,high,radius).clip();
      pdf.image(bytes,left,top,{cover:[wide,high],align:'center',valign:'center'});
    }catch{
      // The text and default hero remain usable if a custom image cannot be decoded.
    }finally{pdf.restore();}
  }

  try{
    const name=profile.name||'Student Portfolio';
    const intro=[profile.headline,profile.location,profile.intro].filter(Boolean);
    const left=x+88,heroWidth=width-108;
    font(name,26,'#ffffff',true);
    const nameHeight=pdf.heightOfString(name,{width:heroWidth});
    let heroHeight=52+nameHeight;
    for(const line of intro){
      font(line,11,'#e1eeff');
      heroHeight+=pdf.heightOfString(line,{width:heroWidth})+5;
    }
    heroHeight=Math.max(heroHeight,126);
    pdf.roundedRect(x,46,width,heroHeight,12).fill(navy);
    if(options.banner){
      picture(options.banner,x,46,width,heroHeight,12);
      pdf.save().fillOpacity(.85).roundedRect(x,46,width,heroHeight,12).fill(navy).restore();
    }
    pdf.circle(x+43,99,25).fill('#dceeff');
    const initials=profile.name.split(/\s+/).filter(Boolean).slice(0,2).map(word=>Array.from(word)[0]).join('').toUpperCase()||'DI';
    font(initials,17,navy,true);
    pdf.text(initials,x+18,89,{width:50,align:'center'});
    picture(options.avatar,x+18,74,50,50,25);
    font('DINTERNS PORTFOLIO',9,'#bcdcff',true);
    pdf.text('DINTERNS PORTFOLIO',left,65,{width:heroWidth,characterSpacing:1.3});
    font(name,26,'#ffffff',true);
    pdf.text(name,left,80,{width:heroWidth});
    for(const line of intro){
      font(line,11,'#e1eeff');
      pdf.text(line,left,pdf.y+3,{width:heroWidth});
    }
    pdf.y=46+heroHeight+14;
    if(options.profileLink)link('Open online portfolio',options.profileLink);
    if(options.resumeLink)link('Open resume PDF',options.resumeLink);

    let hasCertificates=false;
    if(options.certificates)for await(const certificate of options.certificates){
      if(!hasCertificates){heading('DInterns Certificates');hasCertificates=true;}
      ensureSpace(78);
      write(certificate.name,12,navy,true);
      write(credentialLabels[certificate.type]+' · DInterns · Issued '+issueDate.format(certificate.issueDate),9,muted);
      link('Verify '+certificate.id,options.site+'/verify-certificate?id='+encodeURIComponent(certificate.id));
      pdf.moveDown(.65);
    }
    if(profile.about){heading('About Me');write(profile.about);}
    if(profile.skills?.length){heading('Skills');write(profile.skills.join('  ·  '));}
    if(profile.projects?.length){
      heading('Projects');
      for(const project of profile.projects){
        ensureSpace(76);
        write(project.title,12,navy,true);
        if(project.description)write(project.description);
        if(project.stack)write(project.stack,9,muted);
        if(project.repo)link('Repository',project.repo);
        if(project.demo)link('Live demo',project.demo);
        pdf.moveDown(.7);
      }
    }
    if(profile.contacts?.length){
      heading('Contact');
      for(const contact of profile.contacts){
        ensureSpace(34);
        const href=contact.type==='email'?'mailto:'+contact.value:contact.type==='phone'?'tel:'+contact.value:
          contact.type==='whatsapp'?'https://wa.me/'+contact.value.slice(1):contact.value;
        write(contact.label,10,navy,true);
        link(contact.value,href);
        pdf.moveDown(.4);
      }
    }
    if(profile.profiles?.length){
      heading('Profiles');
      for(const profileLink of profile.profiles){
        ensureSpace(34);
        write(profileLink.label,10,navy,true);
        link(profileLink.url,profileLink.url);
        pdf.moveDown(.4);
      }
    }
    const {start,count}=pdf.bufferedPageRange();
    for(let index=start;index<start+count;index++){
      pdf.switchToPage(index);
      const footer=pdf.page.height-37;
      pdf.moveTo(x,footer-9).lineTo(x+width,footer-9).lineWidth(.5).stroke('#d9e5f6');
      font('DInterns',8,muted);
      pdf.text('DInterns',x,footer,{lineBreak:false});
      const pageLabel=String(index-start+1)+' / '+count;
      pdf.text(pageLabel,x+width-pdf.widthOfString(pageLabel),footer,{lineBreak:false});
    }
  }finally{
    pdf.end();
  }
  return result;
}
