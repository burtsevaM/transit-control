"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import {usePathname} from "next/navigation";
import {BusFront,Clock3,Layers3,LocateFixed,Minus,Plus,Upload} from "lucide-react";
import type {ReactNode} from "react";
import {coordinate,eventPosition,getRoute,lastPoint} from "@/lib/telemetry";
import {SessionProvider,useSession} from "./session";
import {ImportDialog,ScenarioLibrary} from "./dialogs";

const MapScene=dynamic(()=>import("./map-scene"),{ssr:false});
const navigation=[["/monitoring","Мониторинг"],["/simulator","Симулятор"],["/trips","Рейсы"]] as const;

export function Workspace({children}:{children:ReactNode}) {
  return <SessionProvider><Shell>{children}</Shell></SessionProvider>;
}
function Shell({children}:{children:ReactNode}) {
  const page=usePathname();
  const {mode3d,setMode3d,altitude,setAltitude,setOverlay,overlay,run,draft,cursor,selected,setFocus}=useSession();
  const current=lastPoint(run.fleet[selected]??[],cursor);
  function locate() {
    const event=draft.events[0];
    setFocus({position:page==="/simulator"&&event?eventPosition(draft,event):current?coordinate(current):getRoute(run.scenario.route).shape[0]});
  }
  return <div className="workspace">
    <MapScene page={page}/>
    <header className="topbar">
      <Link href="/monitoring" className="glass brand" aria-label="Маршрут. Мониторинг"><span><BusFront size={22}/></span>Маршрут</Link>
      <nav className="glass navigation" aria-label="Разделы">
        {navigation.map(([href,title])=><Link key={href} href={href} aria-current={page===href?"page":undefined}>{title}</Link>)}
      </nav>
      <div className="top-actions">
        {page==="/simulator" ? <button className="glass capsule" onClick={()=>setOverlay("library")}><Layers3 size={18}/>Сценарии</button>
          : page==="/trips" ? <span className="glass capsule"><Clock3 size={18}/>28 ноября 2026</span>
          : <><button className="glass capsule" onClick={()=>setOverlay("import")}><Upload size={18}/>Загрузить трек</button>
            <span className="glass capsule online"><i className="dot success"/>{run.source==="import"?"Импорт":run.source==="demo"?"Демо":"Симуляция"}</span></>}
      </div>
    </header>
    <main className={"page-content "+page.slice(1)}>{children}</main>
    <aside className="map-tools" aria-label="Управление картой">
      <button className="glass tool" onClick={()=>setMode3d(!mode3d)} title={mode3d?"Переключиться в 2D":"Переключиться в 3D"} aria-label="Режим 3D" aria-pressed={mode3d}>{mode3d?"3D":"2D"}</button>
      <div className="glass tool-pair">
        <button className="tool" disabled={altitude<=30} onClick={()=>setAltitude(Math.max(30,altitude-15))} aria-label="Приблизить"><Plus size={20}/></button>
        <button className="tool" disabled={altitude>=90} onClick={()=>setAltitude(Math.min(90,altitude+15))} aria-label="Отдалить"><Minus size={20}/></button>
      </div>
      <button className="glass tool" onClick={locate} aria-label="Показать выбранное на карте"><LocateFixed size={20}/></button>
      <output className="altitude" aria-label="Высота камеры">{altitude} м</output>
    </aside>
    <div className="glass legend" aria-label="Легенда карты">
      <span><i/>План</span><span><i/>Факт</span><span><i/>Сход</span>
    </div>
    {overlay==="import" && <ImportDialog/>}
    {overlay==="library" && <ScenarioLibrary/>}
  </div>;
}
