import {z} from 'zod';
import {additionalLabs as legacyDomainLabs} from './lab-domain-curriculum.js';
import {nativeLabs} from './lab-native-curriculum.js';

export const labFee=4900;
export const labLevels=['Intern','Junior Developer','Senior Developer'] as const;
export const workspace=z.enum(['frontend','backend','full-stack','toolchain']);
export const labToolchain=z.enum(['c','cpp','python','java','kotlin','terraform','spice','kicad','design']);
const text=(max:number)=>z.string().trim().min(1).max(max);
export const slug=z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(60);
export const files=z.object({html:z.string().max(10_000),css:z.string().max(10_000),js:z.string().max(10_000),api:z.string().max(10_000),program:z.string().max(10_000).optional()}).strict();
const method=z.enum(['GET','POST','PUT','PATCH','DELETE']);
const localPath=z.string().regex(/^\/api\/[a-z0-9/_-]+$/i).max(120);
export const apiRoutes=z.array(z.object({
  method,path:localPath,
  status:z.number().int().min(200).max(599),body:z.json(),
  when:z.object({field:text(70),operator:z.enum(['equals','atMost','missing']),value:z.union([z.string().max(120),z.number(),z.boolean(),z.null()]).optional()}).strict().optional(),
}).strict()).max(50).refine(rows=>{
  const defaults=rows.filter(row=>!row.when);
  return new Set(defaults.map(row=>row.method+' '+row.path)).size===defaults.length;
},'Use only one default response for each method and path');
export const apiRequest=z.object({method,path:localPath,body:z.json().optional()}).strict();
export function simulateRequest(routes:z.infer<typeof apiRoutes>,request:z.infer<typeof apiRequest>){
  const candidates=routes.filter(route=>route.method===request.method&&route.path===request.path);
  const input=request.body;
  const matching=candidates.find(({when})=>{
    if(!when)return false;
    const present=input!==null&&typeof input==='object'&&Object.hasOwn(input,when.field);
    const field=present?(input as Record<string,unknown>)[when.field]:undefined;
    if(when.operator==='missing')return !present;
    if(when.operator==='equals')return present&&field===when.value;
    return typeof field==='number'&&typeof when.value==='number'&&field<=when.value;
  });
  return matching??candidates.find(route=>!route.when)??{status:404,body:{error:'route_not_found'}};
}
const check=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('source'),label:text(160),file:z.enum(['html','css','js']),contains:text(180)}).strict(),
  apiRequest.extend({kind:z.literal('api'),label:text(160),status:z.number().int().min(200).max(599),field:text(70),expected:z.json()}).strict(),
  z.object({kind:z.literal('program'),label:text(160),stdin:z.string().max(1800),expected:z.string().max(1800).optional()}).strict(),
]);
const task=z.object({title:text(110),brief:text(3000),handoff:text(800).optional(),minutes:z.number().int().min(20).max(600),steps:z.array(text(400)).min(2).max(14),
  starter:files,checks:z.array(check).min(1).max(16),manualReview:z.boolean()}).strict();
export const labDefinition=z.object({slug,title:text(100),summary:text(260),workspace,toolchain:labToolchain.optional(),manager:text(70),intro:text(800),
  published:z.boolean(),tasks:z.tuple([task,task,task])}).strict().superRefine((lab,ctx)=>{
  if(lab.tasks.reduce((sum,item)=>sum+item.minutes,0)<360)ctx.addIssue({code:'custom',path:['tasks'],message:'Plan at least six hours across the three levels'});
  if((lab.workspace==='toolchain')!==Boolean(lab.toolchain))ctx.addIssue({code:'custom',path:['toolchain'],message:'Select a toolchain for a toolchain workspace'});
  for(const [index,item] of lab.tasks.entries()){
    if((lab.workspace==='backend'||lab.workspace==='full-stack')&&!apiRoutes.safeParse(parseApi(item.starter.api)).success){
      ctx.addIssue({code:'custom',path:['tasks',index,'starter','api'],message:'Enter valid API route JSON'});
    }
    if(lab.workspace==='toolchain'&&!item.starter.program?.trim())ctx.addIssue({code:'custom',path:['tasks',index,'starter','program'],message:'Supply a starter program or project file'});
    if(item.checks.some(rule=>(rule.kind==='program')!==(lab.workspace==='toolchain'))){
      ctx.addIssue({code:'custom',path:['tasks',index,'checks'],message:'Use program checks for a toolchain workspace only'});
    }
    if(lab.workspace==='toolchain'&&item.checks.length>3)ctx.addIssue({code:'custom',path:['tasks',index,'checks'],message:'Use at most three program checks per level'});
  }
});
export type LabDefinition=z.infer<typeof labDefinition>;
export type LabToolchain=z.infer<typeof labToolchain>;
export type LabFiles=z.infer<typeof files>;
export type LabTask=LabDefinition['tasks'][number];
export function parseApi(value:string):unknown{try{return JSON.parse(value);}catch{return null;}}

const projectHandoffs:Record<string,readonly [string,string,string]>={
  'frontend-development':[
    'A retailer is opening its first online store. Your first delivery is the catalogue customers will browse on their phones.',
    'The retailer has approved the catalogue. Shoppers can see the products, but they still need a cart they can use and come back to. Build it into the storefront you already started.',
    'The cart is ready for the client demo. Finish checkout, test keyboard and mobile navigation, and keep the storefront responsive while orders are submitted.',
  ],
  'backend-development':[
    'The storefront team is waiting for inventory data. Give them a predictable catalogue API to integrate with.',
    'The catalogue is live in the simulator. The next client demo needs order creation and clear responses when stock or quantity is invalid. Keep the inventory routes working.',
    'Orders are coming through. The warehouse team needs fulfilment updates that handle repeat requests and invalid transitions consistently.',
  ],
  'full-stack-development':[
    'A retailer needs one storefront backed by our catalogue API. Build the first connection and make missing data understandable.',
    'The storefront is showing live simulator data. Keep that catalogue and connect the order form to the same API so shoppers can complete an order.',
    'The order form is ready. Before launch, the client wants shoppers to track their orders and recover gracefully when a lookup fails.',
  ],
};
export function assignmentHandoff(lab:LabDefinition,level:number){
  return lab.tasks[level].handoff??projectHandoffs[lab.slug]?.[level]??(level===0?'Your project starts with this assignment.':'Build on your previous work for the next phase of the project.');
}

const blank={html:'',css:'',js:'',api:'[]'};
const source=(label:string,file:'html'|'css'|'js',contains:string)=>({kind:'source' as const,label,file,contains});
const api=(label:string,method:'GET'|'POST'|'PATCH',path:string,status:number,field:string,expected:unknown,body?:Record<string,unknown>)=>({kind:'api',label,method,path,status,field,expected,body});
const starterHtml='<!doctype html>\n<html lang="en">\n<head><title>Your storefront</title></head>\n<body>\n  <!-- Build the storefront here -->\n</body>\n</html>';
const storeStarter={...blank,html:starterHtml,css:'/* Add storefront styles here. */',js:'// Connect storefront interactions here.'};
const apiStarter={...blank,api:JSON.stringify([{method:'GET',path:'/api/health',status:200,body:{status:'ok'}}],null,2)};
const lessons=[
  {slug:'frontend-development',title:'Frontend Development',summary:'Build an accessible, responsive storefront and connect its shopping interactions.',workspace:'frontend',manager:'Maya Rao',
    intro:'Welcome to the frontend team. A small retailer needs an online storefront. Start with the catalogue, then add shopping interactions and polish the checkout. Your first brief is in Task Folder.',tasks:[
      {title:'Build the product catalogue',brief:'Create a storefront for a small retailer. Show at least three products with names and prices. A shopper should be able to browse it comfortably on a phone.',minutes:100,starter:storeStarter,
        steps:['Sketch a header, main product section and footer. Put an h1 in the page header and use one article per product.','Give each product an Add to cart button and label it clearly.','Create a CSS grid and a media query that adapts the columns on small screens.','Preview the page at wide and narrow widths. Check the tab order, headings and visible prices.'],checks:[source('Main landmark','html','<main'),source('Catalogue cards','html','<article'),source('Product buttons','html','<button'),source('Responsive CSS','css','@media')],manualReview:true},
      {title:'Make the shopping cart interactive',brief:'Extend your catalogue so shoppers can add or remove products and see the total update. Preserve the cart when the page reloads.',minutes:120,starter:storeStarter,
        steps:['Add a clearly labelled cart section and a visible quantity and total.','Represent items with stable IDs and integer prices in paise. Update the cart when a button is pressed.','Save cart contents in browser storage and restore them on reload. Handle empty carts.','Try adding two products, removing one and reloading. Check the total and keyboard controls.'],checks:[source('Cart section','html','id="cart"'),source('Event handling','js','addEventListener'),source('Cart storage','js','localStorage')],manualReview:true},
      {title:'Ship an accessible checkout',brief:'Complete a checkout form and test the full shopping journey. The preview should simulate placing an order without collecting real payment details.',minutes:150,starter:storeStarter,
        steps:['Create a checkout form with associated labels for name and order notes.','Handle form submission, empty cart and invalid fields without reloading the preview.','Announce order success using a live region. Keep the cart usable by keyboard.','Test mobile layout, the empty state, a complete order and repeat submissions.'],checks:[source('Checkout form','html','<form'),source('Accessible feedback','html','aria-live'),source('Submit handler','js','preventDefault')],manualReview:true},
    ]},
  {slug:'backend-development',title:'Backend Development',summary:'Design a warehouse API, test endpoint contracts, and handle order failures.',workspace:'backend',manager:'Kabir Shah',
    intro:'Welcome to the backend team. A warehouse needs reliable inventory endpoints. Build and test the API contracts in the simulator so the storefront team can integrate safely.',tasks:[
      {title:'Define the inventory API',brief:'Use the API simulator to define the JSON contract for inventory, individual items and a missing item. The request console runs methods against your local routes.',minutes:100,starter:apiStarter,
        steps:['Keep the health endpoint. Add GET /api/products with status 200 and a body containing an items array and count of 2.','Return an item from GET /api/products/sku-1 with status 200 and an id of sku-1.','Define GET /api/products/missing with status 404 and error of product_not_found.','Run each request and check status, JSON keys and values.'],checks:[api('List reports two products','GET','/api/products',200,'count',2),api('Item includes its SKU','GET','/api/products/sku-1',200,'id','sku-1'),api('Missing SKU returns 404','GET','/api/products/missing',404,'error','product_not_found')],manualReview:false},
      {title:'Design order creation and validation',brief:'Create an order endpoint that inspects the request JSON. Use conditional responses to validate missing quantities, nonpositive quantities and unavailable stock before the default success response.',minutes:120,starter:apiStarter,
        steps:['Add the default POST /api/orders response with status 201 and state of created.','Add two conditional responses for the same path with status 422 and error of invalid_quantity. Use when with field quantity and operator missing for one. Use operator atMost and value 0 for the other.','Add a condition on sku using operator equals and value sku-sold-out. Return status 409 and error of out_of_stock. Keep quantity validation before the stock rule.','Send POST requests with quantity 2, quantity 0, no quantity and sku-sold-out. Record representative payloads and explain what additional validation a production API needs.'],checks:[api('Create an order','POST','/api/orders',201,'state','created',{quantity:2,sku:'sku-1'}),api('Reject invalid quantity','POST','/api/orders',422,'error','invalid_quantity',{quantity:0,sku:'sku-1'}),api('Reject missing quantity','POST','/api/orders',422,'error','invalid_quantity',{sku:'sku-1'}),api('Reject unavailable stock','POST','/api/orders',409,'error','out_of_stock',{quantity:1,sku:'sku-sold-out'})],manualReview:false},
      {title:'Define fulfilment and retry behaviour',brief:'Design response contracts for an order in fulfilment, a retry and a conflict. Explain how a production API would store orders and prevent duplicate fulfilment.',minutes:150,starter:apiStarter,
        steps:['Add PATCH /api/orders/order-1 with status 200 and state of packed.','Replay the example using PATCH /api/orders/order-1/retry with status 200 and state of packed.','Model an illegal transition via PATCH /api/orders/order-1/conflict with status 409 and error of invalid_transition.','Run all three requests and explain where you would enforce the state transition.'],checks:[api('Order can be packed','PATCH','/api/orders/order-1',200,'state','packed'),api('Replay is consistent','PATCH','/api/orders/order-1/retry',200,'state','packed'),api('Invalid transition is reported','PATCH','/api/orders/order-1/conflict',409,'error','invalid_transition')],manualReview:true},
    ]},
  {slug:'full-stack-development',title:'Full Stack Development',summary:'Connect a storefront to a simulated API and build a complete order flow.',workspace:'full-stack',manager:'Isha Mehta',
    intro:'Welcome to our product team. A local retailer wants a dashboard and a small storefront. You will own both sides of the integration. The first task is ready in Task Folder.',tasks:[
      {title:'Render products from an API',brief:'Create a catalogue endpoint and render its products in your storefront. The preview provides a local fetch implementation for your API simulator.',minutes:100,starter:{...storeStarter,api:apiStarter.api},
        steps:['Add GET /api/products with count of 2 and an items array of two products.','Fetch /api/products from JavaScript and render every item into the page.','Use a main section with a heading and an empty or error state.','Test the endpoint in the request console, then check the browser preview.'],checks:[source('Product request','js','/api/products'),source('Main landmark','html','<main'),api('Catalogue count','GET','/api/products',200,'count',2)],manualReview:true},
      {title:'Create orders from the storefront',brief:'Let a shopper submit an order request and see a clear response. Pass the quantity as JSON and use the API simulator for both success and validation.',minutes:120,starter:{...storeStarter,api:apiStarter.api},
        steps:['Add the default POST /api/orders response with status 201 and state of created.','For the same route add a conditional response with when.field quantity, when.operator atMost and when.value 0. Return status 422 and error of invalid_quantity.','Build a form and send the quantity using JSON.stringify in the fetch body. Show a success or error message without losing the form state.','Use the request console and browser preview to check both outcomes and repeated button presses.'],checks:[source('Order form','html','<form'),source('Order request','js','/api/orders'),api('Order response','POST','/api/orders',201,'state','created',{quantity:2}),api('Validation response','POST','/api/orders',422,'error','invalid_quantity',{quantity:0})],manualReview:true},
      {title:'Build order tracking and recovery',brief:'Extend the storefront with tracking, failure recovery and accessible feedback. Deliver a consistent UI and API contract.',minutes:150,starter:{...storeStarter,api:apiStarter.api},
        steps:['Add GET /api/orders/order-1 with state of packed, and a 404 route at /api/orders/missing.','Build an order lookup that calls the matching endpoint and shows status or the missing-order message.','Use a live region to announce results and keep a retry path visible.','Test the complete journey and describe how the simulator would change with a persistent production backend.'],checks:[source('Tracking endpoint','js','/api/orders'),source('Live status','html','aria-live'),api('Packed state returned','GET','/api/orders/order-1',200,'state','packed'),api('Missing order returned','GET','/api/orders/missing',404,'error','order_not_found')],manualReview:true},
    ]},
  {slug:'digital-marketing',title:'Digital Marketing',summary:'Build a campaign landing page, compare two messages and report funnel performance.',workspace:'frontend',manager:'Maya Rao',
    intro:'A continuing education team is launching a fictional workshop. Build the campaign page, set up a local A/B preview, then report how the campaign performed using sample data.',tasks:[
      {title:'Build a campaign landing page',brief:'Create a mobile-friendly page for a fictional weekend workshop. Explain who it is for and why they should sign up. Make the call to action link to a signup section on the same page.',handoff:'The client wants a focused landing page before any campaign traffic arrives. Start with one audience, one offer and one clear action.',minutes:105,starter:blank,
        steps:['Use a main landmark with a descriptive h1, a short offer and a clearly labelled call to action.','Link the call to action to a section with id="signup". Explain the next step without requesting real contact details.','Add a media query for a single-column phone layout. Test the link and keyboard focus in both preview widths.'],
        checks:[source('Main landmark','html','<main'),source('Signup destination','html','id="signup"'),source('Phone layout','css','@media')],manualReview:true},
      {title:'Compare campaign messages',brief:'Extend the landing page with two versions of the headline and call to action. Give the reviewer a way to switch between them and count call-to-action clicks for each version locally.',handoff:'The landing page is ready. The marketing team wants to compare a skills-focused message with a career-focused one before choosing a campaign.',minutes:120,starter:blank,
        steps:['Add a labelled version selector with id="variant" and an area that identifies the active version.','Write two headline and call-to-action pairs. Use an event listener to update the page without a reload.','Keep each variant’s click count in localStorage. Switch between variants and reload to verify their counts stay separate.'],
        checks:[source('Variant selector','html','id="variant"'),source('Interaction handlers','js','addEventListener'),source('Local event counts','js','localStorage')],manualReview:true},
      {title:'Report campaign results',brief:'Use fictional campaign data to compare two variants. Variant A has 120 visitors, 36 clicks and 9 signups. Variant B has 160 visitors, 40 clicks and 12 signups. Explain what the results support and what needs further testing.',handoff:'The test ended. Use the sample export to recommend what the team should test next, with separate measures for clicks and signups.',minutes:145,starter:blank,
        steps:['Add a results table with a caption and column headers for visitors, clicks, signups, click rate and signup rate.','Calculate clicks divided by visitors and signups divided by visitors. Format the percentages with Intl.NumberFormat and handle zero visitors.','Write a recommendation based on the two rates. Explain how different visit totals and small samples limit the conclusions.'],
        checks:[source('Results table','html','<table'),source('Accessible table caption','html','<caption'),source('Percentage formatting','js','Intl.NumberFormat')],manualReview:true},
    ]},
  {slug:'data-analytics',title:'Data Analytics',summary:'Clean a sample sales dataset, build a dashboard and explain business trends using JavaScript.',workspace:'frontend',manager:'Isha Mehta',
    intro:'The operations team needs a sales dashboard from a fictional weekly export. Inspect the records, calculate reliable metrics and turn the results into a recommendation.',tasks:[
      {title:'Clean the weekly sales export',brief:'Turn the sample sales records into a readable table. Exclude cancelled rows and invalid values, keep the first occurrence of each order ID and report how many rows were excluded.',handoff:'The team has several conflicting totals. Start with a repeatable cleaning rule and show the valid records it produces.',minutes:105,starter:{...blank,js:`const sales = [
  {id: 'A01', day: 'Mon', category: 'Books', units: '2', price: '350', status: 'paid'},
  {id: 'A02', day: 'Tue', category: 'Stationery', units: '4', price: '100', status: 'paid'},
  {id: 'A03', day: 'Wed', category: 'Books', units: '1', price: '500', status: 'cancelled'},
  {id: 'A04', day: 'Thu', category: 'Stationery', units: 'x', price: '100', status: 'paid'},
  {id: 'A05', day: 'Fri', category: 'Books', units: '3', price: '250', status: 'paid'},
  {id: 'A01', day: 'Mon', category: 'Books', units: '2', price: '350', status: 'paid'}
];`},
        steps:['Convert units and price to numbers and use Number.isFinite to reject invalid values. Reject nonpositive units and prices before calculating revenue.','Use a Set to track order IDs. Exclude cancelled orders and report the number of rows removed.','Render the cleaned rows in a table. Confirm that three valid orders remain and that order A01 appears once.'],
        checks:[source('Cleaned records table','html','<table'),source('Numeric validation','js','Number.isFinite'),source('Order ID deduplication','js','new Set')],manualReview:true},
      {title:'Build an interactive sales dashboard',brief:'Build on your cleaned data to show order count, units sold and revenue. Make the category filter update all metrics and the table from the same filtered dataset.',handoff:'The clean export is ready. The team now wants one dashboard where each category can be explored without changing the source records.',minutes:120,starter:blank,
        steps:['Add a labelled category selector with options for all categories, Books and Stationery.','Use array reduce to aggregate count, units and revenue from the active dataset. Add an event listener to recompute all metrics when the selection changes.','Verify that all categories total ₹1,850 and that Books alone totals ₹1,450. Make an empty filtered result display zeroes.'],
        checks:[source('Category selector','html','<select'),source('Metric aggregation','js','.reduce('),source('Filter interaction','js','addEventListener')],manualReview:true},
      {title:'Present an evidence-based recommendation',brief:'Add a daily revenue chart and a short analysis. The dashboard should make it possible to verify the chart numbers and understand how missing or excluded rows affect conclusions.',handoff:'The operations lead will use your dashboard in the weekly meeting. Make the biggest revenue day and the limits of the data easy to explain.',minutes:145,starter:blank,
        steps:['Aggregate revenue by day. Render a labelled bar chart in a figure with a figcaption and expose the same figures in a text summary or table.','Format labels using Intl.NumberFormat. Ensure the chart follows the category filter and displays an empty state when needed.','Call out the highest revenue day and propose a follow-up analysis. Explain why this small sample is insufficient to infer a long-term trend.'],
        checks:[source('Chart figure','html','<figure'),source('Accessible chart caption','html','<figcaption'),source('Revenue formatting','js','Intl.NumberFormat')],manualReview:true},
    ]},
];

const nativeSlugs=new Set(nativeLabs.map(lab=>lab.slug));
export const oldLabSeeds=[...lessons,...legacyDomainLabs].filter(lab=>nativeSlugs.has(lab.slug));
export const initialLabs=[...lessons.filter(lab=>!nativeSlugs.has(lab.slug)),...nativeLabs].map(lab=>labDefinition.parse({...lab,published:true}));
