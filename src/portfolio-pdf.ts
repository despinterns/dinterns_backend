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
type CardLine={text:string;size?:number;color?:string;bold?:boolean;url?:string};
const icons={
  internship:'M4 8h14v9H4z M8 8V5h6v3 M4 11h14',
  lab:'M4 5h14v10H4z M8 18h6 M11 15v3',
  exam:'M8 7l-4 4 4 4 M14 7l4 4-4 4 M12 6l-2 10',
  contact:'M4 6h14v10H4z M4 6l7 6 7-6',
  profile:'M11 4a7 7 0 1 0 0 14 7 7 0 1 0 0-14z M4 11h14 M11 4c-4 4-4 10 0 14 M11 4c4 4 4 10 0 14',
};
type Card={title:string;icon:keyof typeof icons;lines:CardLine[];links?:CardLine[]};

export async function portfolioPdf(profile:ReturnType<typeof publicPortfolioFields>,options:ExportOptions){
  const pdf=new PDFDocument({size:'A4',margins:{top:38,bottom:52,left:46,right:46},bufferPages:true,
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
    if(pdf.y+height>pdf.page.height-pdf.page.margins.bottom)pdf.addPage();
  }
  function heading(title:string){
    write(title,15,navy,true);
    pdf.y+=4;
  }
  function measure(line:CardLine,wide:number){
    font(line.text,line.size??9,line.color??ink,line.bold);
    return pdf.heightOfString(line.text,{width:wide,lineGap:2});
  }
  function drawLine(line:CardLine,left:number,top:number,wide:number){
    font(line.text,line.size??9,line.color??ink,line.bold);
    pdf.text(line.text,left,top,{width:wide,lineGap:2,link:line.url,underline:!!line.url});
    return pdf.y+2;
  }
  const cardGap=7;
  function actionLayout(lines:CardLine[],wide:number){
    const widths=lines.map(line=>{
      font(line.text,line.size??9,line.color??ink,line.bold);
      return pdf.widthOfString(line.text)+1;
    });
    const inline=widths.reduce((sum,item)=>sum+item,0)+9*(lines.length-1)<=wide;
    const heights=lines.map(line=>measure(line,wide)+2);
    return {inline,widths,height:inline?Math.max(...heights):heights.reduce((sum,item)=>sum+item,0)};
  }
  function cardHeight(card:Card,wide:number){
    const title=measure({text:card.title,size:10,bold:true},wide-48);
    const body=card.lines.reduce((total,line)=>total+measure(line,wide-20)+2,0);
    const actions=card.links?.length?actionLayout(card.links,wide-20).height+8:0;
    return 16+Math.max(22,title)+body+actions;
  }
  function drawCard(card:Card,left:number,top:number,wide:number,height:number){
    pdf.roundedRect(left,top,wide,height,8).fillAndStroke('#f7faff','#cfdef5');
    pdf.roundedRect(left+10,top+10,22,22,6).fill('#dceeff');
    pdf.save().translate(left+10,top+10).lineWidth(1.1).lineJoin('round').lineCap('round')
      .path(icons[card.icon]).stroke(blue).restore();
    drawLine({text:card.title,size:10,color:navy,bold:true},left+38,top+10,wide-48);
    let bodyTop=Math.max(top+33,pdf.y+2);
    for(const line of card.lines)bodyTop=drawLine(line,left+10,bodyTop,wide-20);
    if(card.links?.length){
      const layout=actionLayout(card.links,wide-20);
      let actionTop=top+height-layout.height-5;
      pdf.moveTo(left+10,actionTop-5).lineTo(left+wide-10,actionTop-5).lineWidth(.6).stroke('#d9e5f6');
      let actionLeft=left+10;
      card.links.forEach((line,index)=>{
        if(layout.inline){
          drawLine(line,actionLeft,actionTop,layout.widths[index]);
          actionLeft+=layout.widths[index]+9;
        }else actionTop=drawLine(line,left+10,actionTop,wide-20);
      });
    }
  }
  const action=(text:string,url:string):CardLine=>({text,url,color:blue,bold:true});
  function row(cards:(Card|undefined)[],columns:number,titles?:string[]){
    const wide=(width-cardGap*(columns-1))/columns;
    const height=Math.max(...cards.map(card=>card?cardHeight(card,wide):0));
    ensureSpace(height+(titles?29:0));
    if(titles){
      const top=pdf.y;
      titles.forEach((title,index)=>drawLine({text:title,size:15,bold:true,color:navy},
        x+index*(wide+cardGap),top,titles.length===1?width:wide));
      pdf.y=top+26;
    }
    const top=pdf.y;
    cards.forEach((card,index)=>{
      if(card)drawCard(card,x+index*(wide+cardGap),top,wide,height);
    });
    pdf.y=top+height+cardGap;
  }
  function badge(label:string,left:number,top:number){
    font(label,8,navy,true);
    const wide=pdf.widthOfString(label)+18;
    pdf.roundedRect(left,top,wide,17,8.5).fill('#e4f2ff');
    drawLine({text:label,size:8,color:navy,bold:true},left+9,top+3,wide-14);
    return wide;
  }
  function skillBadges(skills:string[]){
    let left=x;
    let top=pdf.y;
    for(const skill of skills){
      font(skill,8,navy,true);
      if(left+pdf.widthOfString(skill)+18>x+width){
        pdf.y=top+23;
        ensureSpace(21);
        left=x;
        top=pdf.y;
      }
      left+=badge(skill,left,top)+6;
    }
    pdf.y=top+22;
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
    const heroTop=pdf.page.margins.top;
    const left=x+88,heroWidth=width-108;
    font(name,26,'#ffffff',true);
    const nameHeight=pdf.heightOfString(name,{width:heroWidth});
    const heroLinks=[
      ...(options.profileLink?[action('Open online portfolio',options.profileLink)]:[]),
      ...(options.resumeLink?[action('Resume PDF',options.resumeLink)]:[]),
    ];
    let heroHeight=43+nameHeight+(heroLinks.length?22:0);
    for(const line of intro){
      font(line,11,'#e1eeff');
      heroHeight+=pdf.heightOfString(line,{width:heroWidth})+1;
    }
    heroHeight=Math.max(heroHeight,126);
    const bottom=heroTop+heroHeight;
    const gradient=pdf.linearGradient(x,heroTop,x+width,bottom);
    gradient.stop(0,'#061c5d').stop(.66,'#0a2e92').stop(1,'#094fc3');
    pdf.roundedRect(x,heroTop,width,heroHeight,12).fill(gradient);
    if(!options.banner){
      const accentTop=heroTop+heroHeight*.55;
      pdf.save().roundedRect(x,heroTop,width,heroHeight,12).clip();
      pdf.polygon([x+width-115,heroTop],[x+width,heroTop],[x+width,bottom],[x+width-220,bottom]).fill('#174bb3');
      pdf.polygon([x+width-40,accentTop],[x+width,accentTop],[x+width,bottom],[x+width-100,bottom]).fill('#419be8');
      pdf.moveTo(x+width-115,heroTop).lineTo(x+width-220,bottom).lineWidth(.8).stroke('#73b8f0').restore();
    }
    if(options.banner){
      picture(options.banner,x,heroTop,width,heroHeight,12);
      pdf.save().fillOpacity(.85).roundedRect(x,heroTop,width,heroHeight,12).fill(navy).restore();
    }
    const avatarY=heroTop+heroHeight/2;
    pdf.circle(x+43,avatarY,25).fill('#dceeff');
    const initials=profile.name.split(/\s+/).filter(Boolean).slice(0,2).map(word=>Array.from(word)[0]).join('').toUpperCase()||'DI';
    font(initials,17,navy,true);
    pdf.text(initials,x+18,avatarY-11,{width:50,align:'center'});
    picture(options.avatar,x+18,avatarY-25,50,50,25);
    pdf.moveTo(left-10,heroTop+18).lineTo(left-10,bottom-18).lineWidth(.65).stroke('#a5c5f4');
    font('DINTERNS PORTFOLIO',9,'#bcdcff',true);
    pdf.text('DINTERNS PORTFOLIO',left,heroTop+19,{width:heroWidth,characterSpacing:1.3});
    font(name,26,'#ffffff',true);
    pdf.text(name,left,heroTop+31,{width:heroWidth});
    for(const line of intro){
      font(line,11,'#e1eeff');
      pdf.text(line,left,pdf.y+1,{width:heroWidth});
    }
    const linksTop=pdf.y+6;
    let linksLeft=left;
    for(const item of heroLinks){
      font(item.text,9,blue,true);
      const buttonWidth=pdf.widthOfString(item.text)+18;
      pdf.roundedRect(linksLeft,linksTop,buttonWidth,19,5).fill('#eff6ff');
      drawLine(item,linksLeft+9,linksTop+3,buttonWidth);
      linksLeft+=buttonWidth+7;
    }
    pdf.y=bottom+10;

    let certificates:Card[]=[];
    let firstCertificateRow=true;
    if(options.certificates)for await(const certificate of options.certificates){
      certificates.push({title:certificate.name,icon:certificate.type,lines:[
        {text:credentialLabels[certificate.type]+' · Issued by DInterns',color:muted},
        {text:issueDate.format(certificate.issueDate),size:8,color:muted},
      ],links:[action('Verified · View certificate',options.site+'/verify-certificate?id='+encodeURIComponent(certificate.id))]});
      if(certificates.length<3)continue;
      row(certificates,3,firstCertificateRow?['DInterns Certificates']:undefined);
      firstCertificateRow=false;
      certificates=[];
    }
    if(certificates.length)row(certificates,3,firstCertificateRow?['DInterns Certificates']:undefined);
    if(profile.about){
      ensureSpace(65);heading('About Me');write(profile.about);pdf.y+=8;
    }
    if(profile.skills?.length){
      ensureSpace(51);heading('Skills');skillBadges(profile.skills);pdf.y+=4;
    }
    if(profile.projects?.length){
      const projects=profile.projects.map<Card>(project=>({
        title:project.title,icon:'exam',
        lines:[...(project.description?[{text:project.description}]:[]),...(project.stack?[{text:project.stack,color:blue,bold:true}]:[])],
        links:[...(project.repo?[action('Repository',project.repo)]:[]),...(project.demo?[action('Live demo',project.demo)]:[])],
      }));
      const columns=projects.length===1?1:3;
      for(let index=0;index<projects.length;index+=columns){
        row(projects.slice(index,index+columns),columns,index===0?['Projects']:undefined);
      }
    }
    const contactCards=profile.contacts?.map<Card>(contact=>{
        const href=contact.type==='email'?'mailto:'+contact.value:contact.type==='phone'?'tel:'+contact.value:
          contact.type==='whatsapp'?'https://wa.me/'+contact.value.slice(1):contact.value;
        return {title:contact.label,icon:'contact',lines:[action(contact.type==='custom'?new URL(contact.value).hostname:contact.value,href)]};
    })??[];
    const profileCards=profile.profiles?.map<Card>(item=>({
      title:item.label,icon:'profile',lines:[action(new URL(item.url).hostname,item.url)],
    }))??[];
    if(contactCards.length&&profileCards.length){
      const rows=Math.max(contactCards.length,profileCards.length);
      for(let index=0;index<rows;index++){
        row([contactCards[index],profileCards[index]],2,index===0?['Contact','Profiles']:undefined);
      }
    }else{
      const cards=contactCards.length?contactCards:profileCards;
      for(let index=0;index<cards.length;index+=2){
        row(cards.slice(index,index+2),2,index===0?[contactCards.length?'Contact':'Profiles']:undefined);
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
