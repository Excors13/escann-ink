import { signs, inks, drawing } from "./marks.js";

const ID = "escann-ink";
const TITLE = "Метки на карте";
const validId = id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
const clean = label => String(label ?? "").replace(/\s+/gu," ").trim().slice(0,80);
const allowed = user => !!user && (!user.isGM || game.user.isGM);
const canDelete = user => user?.id === game.user.id || game.user.isGM;
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
const MIN_SIZE = 25, MAX_SIZE = 200;
// Sizes are percentages of the previous zoom-aware marker size. Old flags have no size.
const percent = n => Number.isFinite(n) ? clamp(Math.round(n / 5) * 5, MIN_SIZE, MAX_SIZE) : 100;
const bucket = scene => "map" + scene;
const edits = scene => "edits" + scene;
const editKey = (user,id) => user.id.length+"_"+user.id+"_"+id;
const keyOf = mark => mark.user.id + ":" + mark.id;
function valid(m) {
  return m && Number.isFinite(m.x) && Number.isFinite(m.y)
    && typeof m.type === "string" && Object.hasOwn(signs,m.type)
    && typeof m.color === "string" && Object.hasOwn(inks,m.color)
    && typeof m.label === "string";
}

// Other players can write only their own User flags. Keep one snapshot per
// editor and mark. Only a live base mark can be edited, never a GM mark.
function sharedEdits(scene) {
  const latest=new Map();
  for (const editor of game.users) {
    const data=editor.getFlag(ID,edits(scene));
    if (!data || typeof data!=="object") continue;
    for (const [k,v] of Object.entries(data)) {
      if (!valid(v) || !Number.isSafeInteger(v.rev) || v.rev<1) continue;
      const prev=latest.get(k);
      // Resolve simultaneous saves consistently regardless of user order.
      if (!prev || v.rev>prev.value.rev || (v.rev===prev.value.rev && editor.id>prev.editor)) {
        latest.set(k,{value:v,editor:editor.id});
      }
    }
  }
  return latest;
}

function resolveMark(user,id,base,latest) {
  if (!valid(base)) return null;
  const shared=!user.isGM && latest.get(editKey(user,id));
  const useEdit=shared && shared.value.rev>(base.rev??0);
  const v=useEdit ? shared.value : base;
  return {id,user,x:v.x,y:v.y,type:v.type,color:v.color,label:clean(v.label),size:percent(v.size),
    rev:v.rev??0,editor:useEdit?shared.editor:user.id};
}

function el(tag, cls, parent, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

let session;
let last = { type: "camp", color: "umber", size: 100 };
const toggle = () => { if (!session) return false; session.toggle(); return true; };

Hooks.once("init", () => {
  game.keybindings.register(ID,"toggle",{
    name: TITLE, hint: "Открыть или закрыть палитру меток.",
    editable: [{key:"KeyM", modifiers:["Shift"]}],
    onDown: event => !event.repeat && toggle()
  });
});
Hooks.on("getSceneControlButtons", controls => {
  const tools = controls.tokens?.tools;
  if (!tools) return;
  tools[ID] = { name: ID, title: TITLE, icon: "fa-solid fa-pen-nib",
    order: Object.keys(tools).length, button: true, visible: true, onChange: toggle };
});
Hooks.on("canvasReady", c => {
  session?.destroy();
  session = null;
  if (c.scene && validId(c.scene.id)) session = new MapInk(c);
});
Hooks.on("canvasTearDown", () => { session?.destroy(); session = null; });
Hooks.on("canvasPan", () => session?.schedule());
Hooks.on("updateUser", (_user, changes) => {
  if (changes.flags || changes.role!==undefined || Object.keys(changes).some(k => k.startsWith("flags."))) session?.refresh();
});
Hooks.on("deleteUser", () => session?.refresh());
Hooks.on("createUser", () => session?.refresh());

class MapInk {
  constructor(c) {
    this.c = c;
    this.scene = c.scene.id;
    this.abort = new AbortController();
    this.board = document.getElementById("board") ?? c.app?.canvas ?? c.app?.view;
    this.layer = el("div","ei-layer",document.body);
    this.layer.setAttribute("aria-hidden","true");
    this.tip = el("div","ei-tip",document.body);
    this.tip.hidden = true;
    const listen = (target, event, fn) => target.addEventListener(event, fn, {capture:true,signal:this.abort.signal});
    listen(window,"resize",()=>{ this.positionPanel(); this.schedule(); });
    listen(window,"blur",()=>{ this.hover(null); if (this.drag) this.close(); });
    listen(window,"pointermove",e=>this.move(e));
    listen(window,"pointerdown",e=>this.down(e));
    listen(window,"pointerup",e=>this.up(e));
    listen(window,"dblclick",e=>this.doubleClick(e));
    listen(window,"pointercancel",()=>{ if (this.drag) this.close(); });
    listen(window,"pointerout",e=>{ if (!e.relatedTarget) this.hover(null); });
    listen(window,"keydown",e=>{
      if (e.key==="Escape" && (this.active || this.drag)) { e.preventDefault(); e.stopImmediatePropagation(); this.close(); }
    });
    this.refresh();
  }

  get active() { return Boolean(this.panel || this.ghost); }
  get alive() { return !this.abort.signal.aborted && this.c.scene?.id === this.scene; }
  destroy() {
    this.abort.abort();
    cancelAnimationFrame(this.frame);
    this.close();
    this.tip.remove();
    this.layer.remove();
  }
  close() {
    this.panel?.remove();
    this.ghost?.remove();
    this.banner?.remove();
    this.panel = this.ghost = this.banner = this.drag = this.edit = this.draft = this.grab = null;
    this.board?.classList.remove("ei-target");
    this.hover(null);
    if (this.alive) this.layout();
  }
  toggle() {
    if (this.active) this.close();
    else if (!this.busy) this.open();
  }
  refresh() {
    this.hover(null);
    this.layer.replaceChildren();
    this.marks = [];
    const latest=sharedEdits(this.scene);
    for (const user of game.users) {
      const data = user.getFlag(ID,bucket(this.scene));
      if (!data || typeof data !== "object") continue;
      for (const [id,value] of Object.entries(data)) {
        if (!validId(id)) continue;
        const mark=resolveMark(user,id,value,latest);
        if (!mark) continue;
        mark.node = el("div","ei-mark",this.layer);
        mark.node.append(drawing(mark.type,mark.color));
        this.marks.push(mark);
      }
    }
    if (this.edit && (!allowed(this.edit.user) || !this.marks.some(m=>keyOf(m)===keyOf(this.edit)))) this.close();
    if (this.drag?.m) {
      const current=this.marks.find(m=>keyOf(m)===keyOf(this.drag.m));
      if (!current || !allowed(current.user) || current.rev!==this.drag.m.rev || current.editor!==this.drag.m.editor ||
          current.x!==this.drag.m.x || current.y!==this.drag.m.y) this.drag=null;
      else this.drag.m=current;
    }
    this.layout();
  }
  schedule() {
    if (this.frame) return;
    this.frame=requestAnimationFrame(()=>{ this.frame=0; if (this.alive) this.layout(); });
  }
  layout() {
    const c=this.c;
    const size = c.dimensions?.size || 100;
    const zoom = c.stage?.scale?.x || 1;
    const base = clamp(size * zoom * 0.73, 24, 68);
    if (this.ghost) this.ghost.style.width=base*this.draft.size/100+"px";
    for (const m of this.marks) {
      const selected=Boolean(this.edit && keyOf(m)===keyOf(this.edit));
      m.pixels=base*(selected && this.panel ? this.scale : m.size)/100;
      m.node.style.width=m.pixels+"px";
      if (this.drag?.m !== m || !this.drag.moved) this.put(m,c.clientCoordinatesFromCanvas({x:m.x,y:m.y}));
      m.node.classList.toggle("ei-selected",selected);
    }
    this.hover(null);
  }
  put(m,point) {
    m.pos=point;
    m.node.style.transform = "translate3d("+point.x+"px,"+point.y+"px,0) translate(-50%,-50%)";
  }
  hit(e) {
    let best=null, dist=Infinity;
    for (const m of this.marks) {
      const d=Math.hypot(m.pos.x-e.clientX,m.pos.y-e.clientY);
      if (d<=Math.max(8,m.pixels*0.49) && d<=dist) { best=m; dist=d; }
    }
    return best;
  }
  hover(m) {
    if (this.focus===m) return;
    this.focus?.node.classList.remove("ei-hover");
    this.focus=m;
    this.tip.hidden=!m;
    if (!m) return;
    m.node.classList.add("ei-hover");
    this.tip.replaceChildren();
    el("div","ei-caption",this.tip,m.label || signs[m.type][0]);
    const w=this.tip.offsetWidth, h=this.tip.offsetHeight;
    const y=m.pos.y-m.pixels/2-9-h;
    this.tip.style.left=clamp(m.pos.x-w/2,4,innerWidth-w-4)+"px";
    this.tip.style.top=(y<4 ? m.pos.y+m.pixels/2+8 : y)+"px";
  }
  point(e) {
    const p=this.c.canvasCoordinatesFromClient({x:e.clientX,y:e.clientY});
    const d=this.c.dimensions;
    const r=d.sceneRect ?? {x:d.sceneX,y:d.sceneY,width:d.sceneWidth,height:d.sceneHeight};
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) ||
        !(p.x>=r.x && p.x<r.x+r.width && p.y>=r.y && p.y<r.y+r.height)) return null;
    return {x:p.x,y:p.y};
  }
  move(e) {
    if (this.drag && e.pointerId===this.drag.pointerId) {
      const g=this.drag;
      if (g.m && Math.hypot(e.clientX-g.x,e.clientY-g.y)>4) g.moved=true;
      if (g.moved) {
        this.hover(null);
        this.put(g.m,{x:e.clientX+g.dx,y:e.clientY+g.dy});
      }
      e.stopImmediatePropagation();
      return;
    }
    const onBoard=e.target===this.board;
    if (this.ghost) {
      this.ghost.hidden=!onBoard;
      this.ghost.style.left=e.clientX+"px";
      this.ghost.style.top=e.clientY+"px";
    }
    this.hover(onBoard && !this.ghost && !e.buttons && !e.altKey ? this.hit(e) : null);
  }
  doubleClick(e) {
    if (e.target!==this.board || e.button!==0 || e.altKey || this.ghost || this.busy) return;
    const m=this.hit(e);
    if (!m || !allowed(m.user)) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (!this.edit || keyOf(m)!==keyOf(this.edit)) this.open(m);
  }
  down(e) {
    if (e.target!==this.board || e.button!==0 || e.isPrimary===false || e.altKey) return;
    const m=this.ghost ? null : this.hit(e);
    // Let clicks through to the board for protected GM markers.
    if (!this.active && (!m || !allowed(m.user))) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (this.busy) return;
    if (m && !allowed(m.user)) {
      ui.notifications.info("Эту метку может изменить только ведущий.");
      return;
    }
    this.drag={m,pointerId:e.pointerId,x:e.clientX,y:e.clientY,
      dx:m ? m.pos.x-e.clientX : 0,dy:m ? m.pos.y-e.clientY : 0};
  }
  up(e) {
    const g=this.drag;
    if (!g || g.pointerId!==e.pointerId || e.button!==0) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    this.drag=null;
    const point=e.target===this.board && this.point({clientX:e.clientX+g.dx, clientY:e.clientY+g.dy});
    if (!point) { this.layout(); ui.notifications.warn("Выбери точку внутри сцены."); return; }
    if (g.m) {
      if (g.moved) {
        const editing=this.edit && keyOf(this.edit)===keyOf(g.m);
        this.save(editing ? this.edit : g.m,point,editing ? this.values() : g.m);
      }
      else if (this.panel && (!this.edit || keyOf(this.edit)!==keyOf(g.m))) this.open(g.m);
    } else if (this.ghost || !this.edit) {
      this.save(this.edit,point,this.ghost ? this.draft : this.values());
    }
  }

  values() {
    return {type:this.type,color:this.color,label:clean(this.input.value),size:this.scale};
  }
  async save(original,point,data) {
    if (this.busy || !this.alive) return;
    const user=original?.user ?? game.user;
    if (!allowed(user) || (!data && !canDelete(user))) return;
    const id=original?.id ?? foundry.utils.randomID();
    const prefix=bucket(this.scene);
    const current=original && resolveMark(user,id,user.getFlag(ID,prefix)?.[id],sharedEdits(this.scene));
    if (original && (!current || current.rev!==original.rev || current.editor!==original.editor || current.size!==original.size ||
        ["label","color","type","x","y"].some(k=>current[k]!==original[k]))) {
      ui.notifications.warn("Метка уже изменилась. Открой её заново."); this.close(); this.refresh(); return;
    }
    // Keep an exactly overlapping icon from masking a different user's mark.
    if (data && this.marks.some(m=> (!original || keyOf(m)!==keyOf(original)) &&
        Math.hypot(m.x-point.x,m.y-point.y)<1)) {
      this.layout();
      ui.notifications.warn("Здесь уже есть метка. Поставь новую чуть в стороне.");
      return;
    }
    const direct=canDelete(user);
    const path=direct ? prefix+"."+id : edits(this.scene)+"."+editKey(user,id);
    const update=data
      ? {["flags."+ID+"."+path]:{x:point.x,y:point.y,type:data.type,color:data.color,label:clean(data.label),size:percent(data.size),rev:(current?.rev??0)+1}}
      : {["flags."+ID+"."+prefix+".-="+id]:null};
    this.busy=true;
    try {
      await (direct ? user : game.user).update(update);
      if (data && !original) last={type:data.type,color:data.color,size:percent(data.size)};
      if (this.alive) { this.close(); this.refresh(); }
    } catch (error) {
      console.error(ID,error);
      if (this.alive) { this.layout(); ui.notifications.error("Не удалось сохранить изменение метки. Проверь права и соединение."); }
    } finally { this.busy=false; }
  }

  place() {
    this.draft=this.values();
    this.panel.remove();
    this.panel=null;
    this.ghost=el("div","ei-ghost",document.body);
    this.ghost.append(drawing(this.type,this.color));
    this.ghost.hidden=true;
    this.banner=el("div","ei-banner",document.body,this.edit ? "Укажи новое место" : "Поставь метку на карте");
    const cancel=el("button","",this.banner,"Отмена · Esc");
    cancel.onclick=()=>this.close();
    this.board?.classList.add("ei-target");
    this.layout();
  }

  positionPanel() {
    if (!this.panel || !this.anchor) return;
    this.panel.style.left=clamp(this.anchor.x,4,innerWidth-this.panel.offsetWidth-4)+"px";
    this.panel.style.top=clamp(this.anchor.y,4,innerHeight-this.panel.offsetHeight-4)+"px";
  }

  open(mark=null) {
    if (mark && !allowed(mark.user)) return;
    this.close();
    this.edit=mark;
    this.type=(mark ?? last).type;
    this.color=(mark ?? last).color;
    this.scale=(mark ?? last).size;
    const box=this.panel=el("form","ei-panel",document.body);
    box.setAttribute("aria-label",TITLE);
    box.autocomplete="off";
    const header=el("header","",box);
    header.onpointerdown=e=>{
      if (e.button!==0 || e.target.closest("button")) return;
      const rect=box.getBoundingClientRect();
      this.grab={x:e.clientX-rect.left,y:e.clientY-rect.top};
      header.setPointerCapture(e.pointerId);
    };
    header.onpointermove=e=>{
      if (!this.grab || !header.hasPointerCapture(e.pointerId)) return;
      this.anchor={x:e.clientX-this.grab.x,y:e.clientY-this.grab.y};
      this.positionPanel();
    };
    header.onlostpointercapture=()=>{this.grab=null;};
    el("span","ei-feather",header).innerHTML='<i class="fa-solid fa-pen-nib"></i>';
    el("strong","",header,mark ? "Изменить метку" : TITLE);
    const button=(parent,cls,text,fn)=>{
      const b=el("button",cls,parent,text);
      b.type="button"; b.onclick=fn;
      return b;
    };
    const close=button(header,"ei-close","×",()=>this.close());
    close.setAttribute("aria-label","Закрыть");
    const body=el("section","ei-body",box);
    const grid=el("div","ei-grid",body);
    const showSigns=()=>{
      for (const item of grid.children) {
        item.setAttribute("aria-pressed",String(item.dataset.sign===this.type));
        item.firstChild.style.color=inks[this.color][1];
      }
    };
    for (const [key,[name]] of Object.entries(signs)) {
      const b=button(grid,"ei-option",undefined,()=>{this.type=key;showSigns();this.input.placeholder=signs[key][0];});
      b.dataset.sign=key;
      b.append(drawing(key,this.color));
      el("span","",b,name);
    }
    showSigns();
    const row=el("div","ei-row",body);
    el("span","ei-label",row,"Чернила");
    const colors=el("div","ei-colors",row);
    const tint=key=>{
      this.color=key; showSigns();
      for (const b of colors.children) b.setAttribute("aria-pressed",String(b.dataset.ink===key));
    };
    for (const [key,[title,value]] of Object.entries(inks)) {
      const b=button(colors,"ei-swatch",undefined,()=>tint(key));
      b.title=title; b.dataset.ink=key;
      b.setAttribute("aria-label",title); b.style.setProperty("--ei-ink",value);
    }
    tint(this.color);
    const sizing=el("div","ei-sizing",body);
    const sizeLabel=el("label","ei-label",sizing,"Размер");
    const slider=el("input","",sizing);
    slider.type="range"; slider.min=MIN_SIZE; slider.max=MAX_SIZE; slider.step=5;
    slider.id=sizeLabel.htmlFor="ei-marker-size";
    slider.value=this.scale;
    const reset=button(sizing,"ei-reset",this.scale+"%",()=>{
      slider.value=100;
      slider.oninput();
    });
    reset.title="Вернуть 100%";
    slider.oninput=()=>{
      this.scale=percent(slider.valueAsNumber);
      reset.textContent=this.scale+"%";
      slider.setAttribute("aria-valuetext",reset.textContent);
      if (this.edit) this.layout();
    };
    slider.setAttribute("aria-valuetext",reset.textContent);
    const label=el("label","ei-label",body,"Подпись при наведении");
    const input=this.input=el("input","",label);
    input.type="text"; input.maxLength=80; input.placeholder=signs[this.type][0]; input.value=mark?.label ?? "";
    const footer=el("div","ei-buttons",body);
    const submit=el("button","ei-primary",footer,mark ? "Сохранить" : "Выбрать место");
    submit.type="submit";
    box.onsubmit=e=>{ e.preventDefault(); if (mark) this.save(mark,mark,this.values()); else this.place(); };
    if (mark) {
      button(footer,"ei-move","Перенести",()=>this.place());
    }
    if (mark && canDelete(mark.user)) {
      const del=button(footer,"ei-delete","",()=>{
        if (del.dataset.confirm) this.save(mark,null,null);
        else {del.dataset.confirm="1";del.textContent="Точно?";del.title="Подтвердить удаление";}
      });
      del.title="Удалить"; del.setAttribute("aria-label","Удалить");
      del.innerHTML='<i class="fa-solid fa-trash-can"></i>';
    }
    el("div","ei-help",body,mark ? "Видна всем." :
      "Видно всем. Двойной щелчок по знаку открывает редактор. Для переноса перетащи знак.");
    this.positionPanel();
    this.layout();
  }
}
