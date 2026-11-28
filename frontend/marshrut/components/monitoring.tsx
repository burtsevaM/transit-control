"use client";

import Link from "next/link";
import {ArrowRight} from "lucide-react";
import {useMemo,useState} from "react";
import {analyze,coordinate,displayTime,distanceToRoute,getRoute,labels,lastPoint,observedEvent,tripId,type PlaybackPoint} from "@/lib/telemetry";
import {useSession} from "./session";

const tabs=[["all","Все"],["events","События"],["offline","Офлайн"]] as const;
function tripLabel(id:string,index:number) {
  return /^V\d+$/.test(id)?tripId(Number(id.slice(1))):tripId(index+1);
}
export function Monitoring() {
  const {selected,setSelected,setFocus,cursor,run,fleetIds,report}=useSession();
  const [query,setQuery]=useState("");
  const [tab,setTab]=useState<(typeof tabs)[number][0]>("all");
  const rows=run.fleet[selected];
  const thisRow=lastPoint(rows??[],cursor);
  const elapsed=run.start??Date.parse(run.fleet[fleetIds[0]]?.[0]?.timestamp??"");
  const visibleReport=useMemo(
    ()=>run.source==="demo"?analyze(observedEvent(rows??[],cursor),run.scenario):report,
    [run.source,run.scenario,report,rows,cursor]
  );
  // Для общего потока сверяем ранее известные точки с текущим временем.
  const route=getRoute(run.scenario.route);
  const fleet=fleetIds.map((id,index)=>{
    const points=run.fleet[id], last=lastPoint(points,cursor);
    const previous=last&&lastPoint(points,last.second-.001);
    const offline=Boolean(last && cursor-last.second>42);
    const departure=Boolean(!offline && last && previous && last.second-previous.second<=42 &&
      distanceToRoute(coordinate(last),route.shape)>run.scenario.threshold &&
      distanceToRoute(coordinate(previous),route.shape)>run.scenario.threshold);
    return {id,last,offline,departure,trip:tripLabel(id,index)};
  });
  const offline=fleet.filter(entry=>entry.offline).length;
  const highlighted=fleet.find(entry=>entry.id===selected);
  const departures=visibleReport.detected.filter(e=>e.kind==="deviation");
  const newest=departures.at(-1);
  const currentDeparture=newest && thisRow && Date.parse(thisRow.timestamp)-Date.parse(newest.to)<=24_000 ? newest : undefined;
  const visibleFleet=fleet.filter(entry=>(entry.id+" "+entry.trip).toLowerCase().includes(query.trim().toLowerCase()) &&
    (tab==="all" || (tab==="offline"?entry.offline:entry.departure||entry.offline)));
  const gaps=useMemo(()=>Object.entries(run.fleet).flatMap(([id,points])=>points.flatMap((point,i)=>{
    const previous=points[i-1];
    return previous && point.second-previous.second>42 ? [{id,time:previous.timestamp,kind:"gps" as const,detail:"Разрыв телеметрии",position:coordinate(previous),second:point.second}] : [];
  })),[run.fleet]);
  const history=[
    ...visibleReport.detected.filter(e=>e.kind!=="gps").map(e=>({id:selected,time:e.from,kind:e.kind,detail:e.distance?e.distance+" м":"",position:e.position})),
    ...fleet.filter(entry=>entry.offline&&entry.last).map(entry=>({id:entry.id,time:entry.last!.timestamp,kind:"gps" as const,detail:"Последняя позиция сохранена",position:coordinate(entry.last!)})),
    ...gaps.filter(gap=>gap.second<=cursor)
  ].sort((a,b)=>Date.parse(b.time)-Date.parse(a.time)).slice(0,4);
  let throughput=0;
  for(const points of Object.values(run.fleet)) {
    const current=lastPoint(points,cursor);
    if(current && current.second>cursor-6) throughput++;
  }
  function choose(id:string,point?:PlaybackPoint) {
    setSelected(id);
    if(point) setFocus({position:coordinate(point)});
  }
  return <>
    <div className="monitor-left">
      <section className="glass panel fleet" aria-label="Автобусы">
        <h1>Мониторинг</h1>
        <div className="fleet-meta muted"><span><i className="dot success"/>{fleet.length-offline} в сети</span><span className={offline?"danger":""}>{offline} без GPS</span></div>
        <input className="search" type="search" placeholder="Найти автобус или рейс" aria-label="Найти автобус или рейс" value={query} onChange={e=>setQuery(e.target.value)}/>
        <div className="segmented" aria-label="Фильтр автобусов">
          {tabs.map(([kind,label])=><button key={kind} aria-pressed={tab===kind} onClick={()=>setTab(kind)}>{label} {kind==="all"?fleet.length:kind==="offline"?offline:fleet.filter(e=>e.departure||e.offline).length}</button>)}
        </div>
        <div className="fleet-list">
          {visibleFleet.map(entry=><button className={"fleet-row "+(entry.id===selected?"selected":"")} key={entry.id} onClick={()=>choose(entry.id,entry.last)}>
            <b className="route-icon">{run.scenario.route.split("-")[0]}</b><span><strong>{entry.id}</strong><small>Маршрут {run.scenario.route.split("-")[0]} · {entry.trip}</small></span>
            <small className={entry.offline?"amber":entry.departure?"danger":"teal"}><i className="dot"/>{entry.offline?"Нет GPS":entry.departure?"Сход":"В пути"}</small>
          </button>)}
          {!visibleFleet.length && <p className="empty">Автобусы не найдены.</p>}
        </div>
        <small className="muted">{run.source==="import"?"Данные из файла": "Данные симулятора"}</small>
      </section>
      <section className="glass stream"><b>Поток телеметрии</b><div className="muted"><span><i className="dot success"/>{(throughput/6).toFixed(1)} точек/с</span><span>{Number.isFinite(elapsed)?displayTime(elapsed+cursor*1000):"—"}</span></div></section>
    </div>
    <section className="glass panel vehicle" aria-label="Выбранный автобус">
      <div className="eyebrow">Выбранный автобус</div><h2>{selected}</h2>
      <p className="muted">Маршрут {run.scenario.route.split("-")[0]} · Рейс {highlighted?.trip??"—"}</p>
      <span className={"pill "+(highlighted?.offline?"warning":currentDeparture?"critical":"positive")}>{highlighted?.offline?"Нет GPS":currentDeparture?"Сход с маршрута":thisRow?"В пути":"Ожидает точку"}</span>
      <div className={"measure "+(newest?"danger":"")}><strong>{newest?.distance??thisRow?.speed_kmh??"—"}</strong> <span>{newest?"м":"км/ч"}</span><small>{newest?"Макс. отклонение от маршрута":"Последняя скорость"}</small></div>
      <div className="last-point"><span className="muted">Последняя точка</span><b>{thisRow?displayTime(thisRow.timestamp):"—"}</b></div>
      <Link className="primary full" href="/trips">Открыть рейс</Link>
    </section>
    <section className="glass events-feed" aria-label="События потока">
      <div className="section-heading"><b>События потока</b><span className="muted">Новые события сверху</span></div>
      {history.length ? history.map(evt=><button className={"feed-row "+(evt.kind==="deviation"?"feed-danger":"")} key={evt.id+evt.time+evt.kind} onClick={()=>{setSelected(evt.id);setFocus({position:evt.position});}}>
        <i className={"dot "+(evt.kind==="deviation"?"red":"warn")}/><span>{displayTime(evt.time)}</span><b>{evt.id}</b><span>{labels[evt.kind]}{evt.detail?" · "+evt.detail:""}</span><small>Показать участок <ArrowRight size={13}/></small>
      </button>):<p className="empty">Здесь появятся обнаруженные события.</p>}
    </section>
  </>;
}
