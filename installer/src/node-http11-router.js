/**
 * Shared process-local whitelist router.
 *
 * HTTP/1.1 is rewritten with http.request / https.request. HTTP/2 sessions opened
 * with http2.connect to a Cursor API host stay HTTP/2 to the caller, and each
 * whitelisted stream is bridged onto the local HTTP/1.1 server.
 *
 * Cursor's legacy always-local extension and the newer Agent Host run in
 * independent Extension Host processes. Node built-in monkey patches cannot
 * cross that boundary, so each active entry point must prepend this payload
 * before webpack initializes its ConnectRPC transport modules.
 */
import {
  CCURSOR_DIR_NAME,
  DEFAULT_HOST,
  DEFAULT_PORT,
  ROUTES_FILE_NAME,
} from './defaults.js';

// V3: 新增 globalThis.__byokRpcRouted(path) 供同进程内的 turn 路由守卫判定 BYOK 是否接管 (见 agent-turn-route-guard.js)
// V4: V3 + http2.connect 桥接。已安装的 V3 有两份内容不同的 payload, 只看标记无法区分, 故递增版本号。
export const HTTP11_ROUTER_VERSION_MARKER = '__byokHttp11RouterV4';
export const HTTP11_ROUTER_SOURCE_MARKER = 'BYOK-HTTP11-ROUTER-V4';

// 任意版本的路由块 (含当前版本): /* BYOK-HTTP11-ROUTER-Vn */ ... /* BYOK-HTTP11-ROUTER-Vn-END */
const ROUTER_BLOCK_RE = /\/\* (BYOK-HTTP11-ROUTER-V\d+) \*\/[\s\S]*?\/\* \1-END \*\/\n?/g;

/**
 * @param {{ guardMarker: string, processLabel: string }} options
 */
export function buildNodeHttp11RouterPayload({ guardMarker, processLabel }) {
  const fallbackHost = JSON.stringify(DEFAULT_HOST);
  const fallbackPort = String(DEFAULT_PORT);
  const ccursorDir = JSON.stringify(CCURSOR_DIR_NAME);
  const routesFile = JSON.stringify(ROUTES_FILE_NAME);
  const guard = JSON.stringify(guardMarker);
  const label = JSON.stringify(processLabel);
  const versionMarker = JSON.stringify(HTTP11_ROUTER_VERSION_MARKER);

  return `/* ${HTTP11_ROUTER_SOURCE_MARKER} */
(function(){
  var VERSION_MARKER=${versionMarker},GUARD_MARKER=${guard},PROCESS_LABEL=${label};
  if(globalThis[VERSION_MARKER]){globalThis[GUARD_MARKER]=true;return;}
  globalThis[VERSION_MARKER]=true;globalThis[GUARD_MARKER]=true;
  var _http=require("http"),_https=require("https"),_fs=require("fs"),_path=require("path"),_os=require("os"),_module=require("module");
  var _proxyHttpRequest=_http.request,_proxyHttpsRequest=_https.request;
  var _proxyHttpGet=_http.get,_proxyHttpsGet=_https.get;
  var _directHttpOwner=_http.__vscodeOriginal||_http;
  var _directHttpRequest=(_http.__vscodeOriginal&&_http.__vscodeOriginal.request)||_proxyHttpRequest;
  var ROUTES_PATH=_path.join(_os.homedir(),${ccursorDir},${routesFile});
  var FALLBACK_HOST=${fallbackHost},FALLBACK_PORT=${fallbackPort};
  var _title=String(process.env.VSCODE_PROCESS_TITLE||""),_widMatch=_title.match(/\\[(\\d+)-\\d+\\]/),WINDOW_ID=_widMatch?_widMatch[1]:null;
  var state={host:FALLBACK_HOST,port:FALLBACK_PORT,base:"http://"+FALLBACK_HOST+":"+FALLBACK_PORT,svcSet:new Set(),methodSet:new Set(),restSet:new Set(),ruleCount:0,restCount:0};
  function baseUrl(host,port){var h=String(host);if(h.indexOf(":")!==-1&&h.charAt(0)!=="[")h="["+h+"]";return"http://"+h+":"+port;}
  function emptyState(){return{host:FALLBACK_HOST,port:FALLBACK_PORT,base:baseUrl(FALLBACK_HOST,FALLBACK_PORT),svcSet:new Set(),methodSet:new Set(),restSet:new Set(),ruleCount:0,restCount:0,stamp:""};}
  function fileStamp(){var st=_fs.statSync(ROUTES_PATH);return st.mtimeMs+":"+st.size;}
  function loadConfig(){try{
    var stamp=fileStamp();
    var cfg=JSON.parse(_fs.readFileSync(ROUTES_PATH,"utf-8"));
    var host=cfg&&cfg.server&&typeof cfg.server.host==="string"&&cfg.server.host.trim()?cfg.server.host.trim():FALLBACK_HOST;
    var rawPort=cfg&&cfg.server&&cfg.server.port;
    var port=(typeof rawPort==="number"||typeof rawPort==="string")&&String(rawPort).trim()?rawPort:FALLBACK_PORT;
    var rules=cfg&&Array.isArray(cfg.redirect)?cfg.redirect:[];
    var svcSet=new Set(),methodSet=new Set(),restSet=new Set(),ruleCount=0,restCount=0;
    for(var i=0;i<rules.length;i++){var rule=rules[i];if(typeof rule!=="string")continue;
      if(rule.indexOf("REST:")===0){restSet.add(rule.slice(5));restCount++;}
      else if(rule.indexOf("/")!==-1){methodSet.add(rule);ruleCount++;}
      else{svcSet.add(rule);ruleCount++;}}
    return{host:host,port:port,base:baseUrl(host,port),svcSet:svcSet,methodSet:methodSet,restSet:restSet,ruleCount:ruleCount,restCount:restCount,stamp:stamp};
  }catch(e){return emptyState();}}
  function applyState(event){state=loadConfig();console.log("[BYOK] "+PROCESS_LABEL+" "+event+" -> "+state.base+" (ConnectRPC="+state.ruleCount+", REST="+state.restCount+")");}
  applyState("routes loaded");
  // 按需刷新: 每次路由判定前比对 routes.json 的 mtime+size, 变化即重载。
  // watchFile 轮询间隔 2s, 而 BYOK 切换后 0.5s 就推送刷新信号 —— 仅靠轮询会让切换后的首批请求用旧规则
  // (IDE 窗口切换后短暂拿到错误模型列表)。routesStore 以 tmp+rename 原子写入, 不会读到半截文件。
  function ensureFresh(){try{if(fileStamp()!==state.stamp)applyState("routes reloaded (on request)");}catch(e){}}
  try{_fs.watchFile(ROUTES_PATH,{interval:2000,persistent:false},function(){applyState("routes reloaded");});}catch(e){console.warn("[BYOK] "+PROCESS_LABEL+" watchFile failed: "+e.message);}
  function normalizeHost(host){return String(host||"").trim().replace(/^\\[|\\]$/g,"").toLowerCase();}
  function isCursorApiHost(host){host=normalizeHost(host);return/(^|\\.)api[234]\\.cursor\\.sh$|(^|\\.)api5\\.cursor\\.sh$|(^|\\.)gcpp\\.cursor\\.sh$|^api\\.playground\\.cursor\\.sh$/.test(host);}
  function pathOnly(pathname){pathname=String(pathname||"");var hash=pathname.indexOf("#");if(hash!==-1)pathname=pathname.slice(0,hash);var query=pathname.indexOf("?");return query===-1?pathname:pathname.slice(0,query);}
  // 同进程判定接口: 路由表是否接管某个 ConnectRPC 路径 (随 routes.json 热更新)
  globalThis.__byokRpcRouted=function(pathname){try{return shouldRedirect(pathname);}catch(e){return false;}};
  function shouldRedirect(pathname){ensureFresh();pathname=pathOnly(pathname);if(!pathname||pathname.length<2)return false;if(state.restSet.has(pathname))return true;var path=pathname.charAt(0)==="/"?pathname.slice(1):pathname;var slash=path.indexOf("/");if(slash===-1)return false;if(state.methodSet.has(path))return true;return state.svcSet.has(path.slice(0,slash));}
  function parseRequest(input){try{
    if(typeof input==="string"){var s=new URL(input);return{hostname:s.hostname,port:s.port,protocol:s.protocol,path:s.pathname+s.search,raw:input,kind:"string"};}
    if(input instanceof URL)return{hostname:input.hostname,port:input.port,protocol:input.protocol,path:input.pathname+input.search,raw:input,kind:"url"};
    if(input&&typeof input==="object"){var hostText=String(input.hostname||input.host||""),port=input.port||"";
      if(!input.hostname&&hostText.charAt(0)!=="["){var colon=hostText.lastIndexOf(":");if(colon>0&&/^\\d+$/.test(hostText.slice(colon+1))){if(!port)port=hostText.slice(colon+1);hostText=hostText.slice(0,colon);}}
      return{hostname:hostText,port:String(port||""),protocol:input.protocol||"",path:input.path||((input.pathname||"/")+(input.search||"")),raw:input,kind:"object"};}
  }catch(e){}return null;}
  function isConfiguredLocal(parsed){if(!parsed||(parsed.protocol&&parsed.protocol!=="http:"))return false;if(normalizeHost(parsed.hostname)!==normalizeHost(state.host))return false;return!parsed.port||String(parsed.port)===String(state.port);}
  function cloneHeaders(headers){var result={};if(!headers)return result;try{if(typeof Headers!=="undefined"&&headers instanceof Headers){headers.forEach(function(value,key){result[key]=value;});return result;}}catch(e){}
    if(Array.isArray(headers)){if(headers.length&&Array.isArray(headers[0])){for(var i=0;i<headers.length;i++)if(headers[i]&&headers[i].length>=2)result[String(headers[i][0])]=headers[i][1];}else{for(var j=0;j+1<headers.length;j+=2)result[String(headers[j])]=headers[j+1];}return result;}
    if(typeof headers==="object")for(var key in headers)if(Object.prototype.hasOwnProperty.call(headers,key))result[key]=headers[key];return result;}
  function routeHeaders(headers){var result=cloneHeaders(headers),hasWid=false;for(var key in result){var lower=key.toLowerCase();if(lower==="host"||lower===":authority")delete result[key];else if(lower==="x-client-wid")hasWid=true;}if(WINDOW_ID&&!hasWid)result["x-client-wid"]=WINDOW_ID;result["x-byok-route-source"]=PROCESS_LABEL;return result;}
  function localOptions(options){var result=Object.assign({},options||{});result.headers=routeHeaders(result.headers);result.agent=false;delete result.host;delete result.servername;delete result.createConnection;delete result.ALPNProtocols;return result;}
  function rewriteOptions(options){var result=localOptions(options);result.protocol="http:";result.hostname=state.host;result.port=state.port;return result;}
  function rewriteUrl(parsed){var path=parsed.path||"/";return state.base+(path.charAt(0)==="/"?path:"/"+path);}
  function directRequest(parsed,second,callback){var cb=typeof second==="function"?second:callback;if(parsed.kind==="object")return _directHttpRequest.call(_directHttpOwner,rewriteOptions(parsed.raw),cb);var options=typeof second==="function"||second==null?{}:second;return _directHttpRequest.call(_directHttpOwner,rewriteUrl(parsed),localOptions(options),cb);}
  function interceptRequest(isHttps){return function(input,options,callback){var parsed=parseRequest(input);if(parsed&&((isCursorApiHost(parsed.hostname)&&shouldRedirect(parsed.path))||isConfiguredLocal(parsed)))return directRequest(parsed,options,callback);var original=isHttps?_proxyHttpsRequest:_proxyHttpRequest;return original.call(isHttps?_https:_http,input,options,callback);};}
  function interceptGet(isHttps){return function(input,options,callback){var parsed=parseRequest(input);if(parsed&&((isCursorApiHost(parsed.hostname)&&shouldRedirect(parsed.path))||isConfiguredLocal(parsed))){var request=(isHttps?_https:_http).request(input,options,callback);request.end();return request;}var original=isHttps?_proxyHttpsGet:_proxyHttpGet;return original.call(isHttps?_https:_http,input,options,callback);};}
  var _http2=require("http2"),_stream=require("stream"),_events=require("events"),_http2Connect=_http2.connect;
  function bridgeHttp2Request(session,headers,options){
    headers=headers||{};
    var method=headers[":method"]||"POST",path=headers[":path"]||"/",localHeaders=routeHeaders(headers);
    for(var key in localHeaders)if(key.charAt(0)===":")delete localHeaders[key];
    var req=_directHttpRequest.call(_directHttpOwner,{protocol:"http:",hostname:state.host,port:state.port,method:method,path:path,headers:localHeaders,agent:false});
    session._localRequests.add(req);
    var duplex=new _stream.Duplex({write:function(chunk,enc,cb){req.write(chunk,enc,cb);},final:function(cb){req.end();cb();},read:function(){if(this._res)this._res.resume();}});
    duplex.session=session;duplex.sentHeaders=headers;duplex.aborted=false;
    duplex.setTimeout=function(ms,cb){req.setTimeout(ms,cb);return duplex;};
    duplex.close=function(code,cb){if(typeof code==="function")cb=code;req.destroy();if(typeof cb==="function")duplex.once("close",cb);duplex.destroy();};
    req.on("response",function(res){duplex._res=res;var responseHeaders={":status":res.statusCode};for(var name in res.headers)if(res.headers[name]!==undefined)responseHeaders[name]=res.headers[name];duplex.emit("response",responseHeaders,0);res.on("data",function(chunk){if(!duplex.push(chunk))res.pause();});res.on("end",function(){duplex.push(null);});res.on("error",function(err){if(!duplex.destroyed)duplex.destroy(err);});});
    req.on("error",function(err){if(!duplex.destroyed)duplex.destroy(err);});
    req.on("close",function(){session._localRequests.delete(req);});
    if(options&&options.endStream===true)duplex.end();
    if(options&&options.signal){var signal=options.signal,abort=function(){req.destroy();if(!duplex.destroyed)duplex.destroy(signal.reason);};if(signal.aborted)abort();else signal.addEventListener("abort",abort,{once:true});}
    return duplex;
  }
  function bridgeHttp2Session(authority,options,listener){
    var session=new _events.EventEmitter();
    session.connecting=false;session.encrypted=true;session.alpnProtocol="h2";session.closed=false;session.destroyed=false;session.socket=void 0;session._localRequests=new Set();
    session.request=function(headers,reqOptions){var path=headers&&headers[":path"]||"/";if(shouldRedirect(path))return bridgeHttp2Request(session,headers,reqOptions);if(!session._real){session._real=_http2Connect.call(_http2,authority,options);session._real.on("error",function(err){if(session.listenerCount("error"))session.emit("error",err);});}return session._real.request(headers,reqOptions);};
    session.ref=function(){return session;};session.unref=function(){return session;};
    session.ping=function(payload,cb){if(typeof payload==="function")cb=payload;process.nextTick(function(){if(typeof cb==="function")cb(null,1);});return true;};
    session.close=function(cb){session.closed=true;process.nextTick(function(){session.emit("close");if(typeof cb==="function")cb();});return session;};
    session.destroy=function(err){session.destroyed=true;session.closed=true;session._localRequests.forEach(function(req){req.destroy(err);});if(session._real&&!session._real.destroyed)session._real.destroy(err);if(err&&session.listenerCount("error"))session.emit("error",err);session.emit("close");return session;};
    process.nextTick(function(){session.emit("connect",session,session.socket);if(typeof listener==="function")listener.call(session,session,session.socket);});
    return session;
  }
  _http2.connect=function(authority,options,listener){if(typeof options==="function"){listener=options;options=undefined;}var target=null;try{target=typeof authority==="string"||authority instanceof URL?new URL(authority):null;}catch(e){}if(!target||!isCursorApiHost(target.hostname))return _http2Connect.call(_http2,authority,options,listener);return bridgeHttp2Session(authority,options,listener);};
  _http.request=interceptRequest(false);_https.request=interceptRequest(true);_http.get=interceptGet(false);_https.get=interceptGet(true);
  try{if(typeof _module.syncBuiltinESMExports==="function")_module.syncBuiltinESMExports();}catch(e){console.warn("[BYOK] "+PROCESS_LABEL+" syncBuiltinESMExports failed: "+e.message);}
  console.log("[BYOK] "+PROCESS_LABEL+" HTTP whitelist router active (config: "+ROUTES_PATH+")");
})();
/* ${HTTP11_ROUTER_SOURCE_MARKER}-END */\n`;
}

/** Verify executable call sites near the prepended entry payload, not a loose marker. */
export function isNodeHttp11RouterPatched(source, guardMarker) {
  const head = source.slice(0, 48000);
  return head.includes(`/* ${HTTP11_ROUTER_SOURCE_MARKER} */`)
    && head.includes(HTTP11_ROUTER_VERSION_MARKER)
    && head.includes(guardMarker)
    && head.includes('_http.request=interceptRequest(false)')
    && head.includes('_https.request=interceptRequest(true)')
    && head.includes('_http2.connect=function')
    && head.includes('globalThis.__byokRpcRouted=function')
    && head.includes('_module.syncBuiltinESMExports');
}

/**
 * 剥离旧版本的路由块, 只保留当前版本。
 * 直接 install (而非 update) 时入口文件里可能残留旧版 payload; 若不剥离, 新版会叠加在旧版之上,
 * 同一进程出现两层 http.request 包装。
 */
export function stripLegacyRouterPayload(source) {
  return source.replace(ROUTER_BLOCK_RE, (block, marker) => (marker === HTTP11_ROUTER_SOURCE_MARKER ? block : ''));
}

/** Install the current router after removing payloads from any older version. */
export function ensureNodeHttpRouter(source, options) {
  const stripped = stripLegacyRouterPayload(source);
  if (isNodeHttp11RouterPatched(stripped, options.guardMarker)) return stripped;
  return buildNodeHttp11RouterPayload(options) + stripped;
}
