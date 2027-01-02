import type { Dashboard, Identity, Order, OrderDetail, PaymentInitialization, PaymentVerification, Product, Session, Customer, Supplier, Category, StockMovement, AnalyticsSales, CustomerPerformance, ProductPerformance, CategoryPerformance, Recommendation, DepletionForecast, SalesForecast } from "./types";
const API_BASE=(import.meta.env.VITE_API_BASE_URL||"https://inventory-management-api-v2-staging.princendukaihe799.workers.dev").replace(/\/$/,"");
const REFRESH_KEY="iskora.refresh.v1",LEGACY_REFRESH_KEY="stockroom.refresh.v1";
let accessToken:string|null=null,refreshInFlight:Promise<boolean>|null=null;
export class ApiError extends Error{constructor(message:string,public status:number,public payload?:unknown,public requestId?:string|null){super(message);this.name="ApiError";}}
function readRefreshToken():string|null{try{const current=sessionStorage.getItem(REFRESH_KEY);if(current)return current;const legacy=sessionStorage.getItem(LEGACY_REFRESH_KEY);if(legacy){sessionStorage.setItem(REFRESH_KEY,legacy);sessionStorage.removeItem(LEGACY_REFRESH_KEY);}return legacy;}catch{return null;}}
function saveSession(s:Pick<Session,"access_token"|"refresh_token">){accessToken=s.access_token;try{sessionStorage.setItem(REFRESH_KEY,s.refresh_token);sessionStorage.removeItem(LEGACY_REFRESH_KEY);}catch{}}
export function clearSession(){accessToken=null;try{sessionStorage.removeItem(REFRESH_KEY);sessionStorage.removeItem(LEGACY_REFRESH_KEY);}catch{}}
export function hasSessionHint(){return Boolean(accessToken||readRefreshToken());}
type ListPayload<T>=T[]|{items:T[];next_cursor?:string|null;has_more?:boolean}|{data:T[]};
function unwrap<T>(v:ListPayload<T>):T[]{if(Array.isArray(v))return v;if(v&&"items"in v&&Array.isArray(v.items))return v.items;if(v&&"data"in v&&Array.isArray(v.data))return v.data;throw new ApiError("Unexpected list response",502,v);}
async function parse<T>(r:Response):Promise<T>{const p=await r.json().catch(()=>null);if(!r.ok){const d=p&&typeof p==="object"&&"detail"in p?String((p as {detail:unknown}).detail):`Request failed (${r.status})`;throw new ApiError(d,r.status,p,r.headers.get("X-Request-ID"));}return p as T;}
async function refreshSession():Promise<boolean>{if(refreshInFlight)return refreshInFlight;refreshInFlight=(async()=>{const refresh_token=readRefreshToken();if(!refresh_token)return false;try{const r=await fetch(`${API_BASE}/auth/refresh`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({refresh_token})});if(!r.ok){if(r.status===401)clearSession();return false;}saveSession(await r.json() as Pick<Session,"access_token"|"refresh_token">);return true;}catch{return false;}})();try{return await refreshInFlight;}finally{refreshInFlight=null;}}
async function request<T>(path:string,init:RequestInit={},authenticated=true):Promise<T>{const send=()=>{const h=new Headers(init.headers);if(init.body&&!h.has("Content-Type"))h.set("Content-Type","application/json");if(authenticated&&accessToken)h.set("Authorization",`Bearer ${accessToken}`);return fetch(`${API_BASE}${path}`,{...init,headers:h});};let r=await send();if(authenticated&&r.status===401&&await refreshSession())r=await send();if(authenticated&&r.status===401)clearSession();return parse<T>(r);}
const json=(method:string,body:unknown):RequestInit=>({method,body:JSON.stringify(body)});
const q=(v:Record<string,string|number|undefined>)=>{const p=new URLSearchParams();for(const[k,x]of Object.entries(v))if(x!==undefined)p.set(k,String(x));const s=p.toString();return s?`?${s}`:"";};
export async function register(i:{business_name:string;business_slug:string;email:string;password:string}){const s=await request<Session>("/auth/register",json("POST",i),false);saveSession(s);return s;}
export async function login(i:{email:string;password:string;business_slug:string}){const s=await request<Session>("/auth/login",json("POST",i),false);saveSession(s);return s;}
export async function requestAccountRecovery(email:string){return request<{message:string}>("/auth/recovery/request",json("POST",{email}),false);}
export async function resetAccountPassword(token:string,password:string){return request<{message:string}>("/auth/recovery/reset",json("POST",{token,password}),false);}
export async function restoreSession(){if(accessToken)return true;return refreshSession();}
export async function logout(){const refresh_token=readRefreshToken();try{if(refresh_token)await request("/v2/auth/logout",json("POST",{refresh_token}));}finally{clearSession();}}
export const api={
me:()=>request<Identity>("/v2/me"),dashboard:(t=5)=>request<Dashboard>(`/v2/analytics/dashboard${q({low_stock_threshold:t})}`),
products:async()=>unwrap(await request<ListPayload<Product>>("/v2/products?limit=100")),createProduct:(b:{name:string;quantity:number;price:number;category_id:number;supplier_id:number|null})=>request<Product>("/v2/products",json("POST",b)),
storageStatus:()=>request<{product_images_enabled:boolean}>("/v2/storage/status"),
productImages:()=>request<{images:Record<string,string>;expires_in:number}>("/v2/products/images"),
uploadProductImage:async(id:number,file:File)=>{
 if(!["image/jpeg","image/png","image/webp"].includes(file.type)||file.size<=0||file.size>5*1024*1024)throw new ApiError("Choose a JPEG, PNG or WebP image up to 5 MB.",422);
 const upload=await request<{upload_url:string;headers:Record<string,string>;}>(`/v2/products/${id}/image/upload-url`,json("POST",{content_type:file.type,file_size:file.size}));
 try{
  const response=await fetch(upload.upload_url,{method:"PUT",headers:upload.headers,body:file});
  if(!response.ok)throw new ApiError("The image could not be uploaded to private storage.",response.status);
  await request(`/v2/products/${id}/image/complete`,{method:"POST"});
 }catch(error){
  await request(`/v2/products/${id}/image`,{method:"DELETE"}).catch(()=>undefined);
  throw error;
 }
},
deleteProductImage:(id:number)=>request(`/v2/products/${id}/image`,{method:"DELETE"}),updateProduct:(id:number,b:Partial<Pick<Product,"name"|"price"|"category_id"|"supplier_id">>)=>request<Product>(`/v2/products/${id}`,json("PATCH",b)),deleteProduct:(id:number)=>request(`/v2/products/${id}`,{method:"DELETE"}),adjustStock:(id:number,quantity_change:number)=>request(`/v2/products/${id}/stock`,json("PATCH",{quantity_change})),
categories:()=>request<Category[]>("/v2/categories"),createCategory:(name:string)=>request<Category>("/v2/categories",json("POST",{name})),deleteCategory:(id:number)=>request(`/v2/categories/${id}`,{method:"DELETE"}),
customers:async()=>unwrap(await request<ListPayload<Customer>>("/v2/customers?limit=100")),createCustomer:(b:Omit<Customer,"id">)=>request<Customer>("/v2/customers",json("POST",b)),updateCustomer:(id:number,b:Partial<Omit<Customer,"id">>)=>request<Customer>(`/v2/customers/${id}`,json("PATCH",b)),deleteCustomer:(id:number)=>request(`/v2/customers/${id}`,{method:"DELETE"}),customerOrders:(id:number)=>request<OrderDetail[]>(`/v2/customers/${id}/orders?limit=100`),
suppliers:async()=>unwrap(await request<ListPayload<Supplier>>("/v2/suppliers?limit=100")),createSupplier:(b:Omit<Supplier,"id">)=>request<Supplier>("/v2/suppliers",json("POST",b)),updateSupplier:(id:number,b:Partial<Omit<Supplier,"id">>)=>request<Supplier>(`/v2/suppliers/${id}`,json("PATCH",b)),deleteSupplier:(id:number)=>request(`/v2/suppliers/${id}`,{method:"DELETE"}),
orders:async()=>unwrap(await request<ListPayload<Order>>("/v2/orders?limit=100")),createOrder:(customer_id:number)=>request<Order>("/v2/orders",json("POST",{customer_id})),order:(id:number)=>request<OrderDetail>(`/v2/orders/${id}`),addOrderItem:(id:number,product_id:number,quantity:number)=>request(`/v2/orders/${id}/items`,json("POST",{product_id,quantity})),updateOrderStatus:(id:number,status:string)=>request<Order>(`/v2/orders/${id}/status`,json("PATCH",{status})),deleteOrder:(id:number)=>request(`/v2/orders/${id}`,{method:"DELETE"}),
stockMovements:()=>request<StockMovement[]>("/v2/stock-movements?limit=100"),sales:(period="day",days=30)=>request<AnalyticsSales>(`/v2/analytics/sales${q({period,days})}`),productPerformance:()=>request<ProductPerformance>("/v2/analytics/products/performance?limit=10"),customerPerformance:()=>request<CustomerPerformance>("/v2/analytics/customers/performance?limit=20"),categoryPerformance:()=>request<CategoryPerformance>("/v2/analytics/categories/performance?limit=20"),recommendations:()=>request<{recommendations:Recommendation[]}>("/v2/analytics/recommendations"),depletionForecast:()=>request<DepletionForecast>("/v2/analytics/inventory/depletion-forecast?history_days=30"),salesForecast:()=>request<SalesForecast>("/v2/analytics/forecast?horizon_days=7&history_days=30"),
initializePayment:(id:number)=>request<PaymentInitialization>("/v2/payments/initialize",json("POST",{order_id:id})),verifyPayment:(ref:string)=>request<PaymentVerification>(`/v2/payments/${encodeURIComponent(ref)}/verify`,{method:"POST"})
};