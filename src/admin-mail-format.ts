import MarkdownIt from 'markdown-it';

// Parse only the message body. HTML, embedded images and arbitrary URL schemes are disabled.
const markdown=new MarkdownIt({html:false,linkify:true,breaks:true}).disable(['image','strikethrough']);
const safeLink=markdown.validateLink;
markdown.validateLink=url=>/^(?:https?:\/\/|mailto:)/i.test(url)&&safeLink(url);
markdown.renderer.rules.link_open=(tokens,index,options,_env,renderer)=>{
  tokens[index].attrSet('style','color:#1749ae;text-decoration:underline;overflow-wrap:anywhere');
  tokens[index].attrSet('rel','noopener noreferrer');
  return renderer.renderToken(tokens,index,options);
};

export function formatAdminMessage(message:string){
  const lines:string[]=[];
  const paragraphs=message.split(/\r?\n\s*\r?\n/).map(paragraph=>{
    const env={};
    const tokens=markdown.parseInline(paragraph,env)[0]?.children??[];
    let text='',link='',start=0;
    for(const token of tokens){
      if(token.type==='link_open'){
        link=String(token.attrGet('href')??'');
        start=text.length;
      }else if(token.type==='link_close'){
        if(link&&text.slice(start)!==link.replace(/^mailto:/i,''))text+=' ('+link+')';
      }else if(token.type==='softbreak'||token.type==='hardbreak')text+='\n';
      else text+=token.content;
    }
    lines.push(text);
    return '<p style="margin:0 0 16px;overflow-wrap:anywhere">'+markdown.renderer.renderInline(tokens,markdown.options,env)+'</p>';
  });
  return {lines,formattedBody:paragraphs.join('')};
}
