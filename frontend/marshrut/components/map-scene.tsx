"use client";

import mapboxgl, {type GeoJSONSource,type Map as MapboxMap,type ModelSourceSpecification,type StyleSpecification} from "mapbox-gl";
import type {Feature,FeatureCollection,LineString,Point as GeoPoint} from "geojson";
import {useEffect,useMemo,useRef,useState} from "react";
import {coordinate,eventPosition,getRoute,labels,lastPoint,observedEvent,plannedStops,trackSegments,type Coordinate} from "@/lib/telemetry";
import {useSession} from "./session";

const endpoint=process.env.NEXT_PUBLIC_MAPBOX_STYLE_URL;
const token=process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN;
const initial:Coordinate=[73.4005,61.2523];
const bus="selected-bus";
const busSource="selected-bus-source";
const shelter:Coordinate=[73.439824,61.248417];
const preferredPitch=50;
const defaultStyle:StyleSpecification={
  version:8, sources:{}, layers:[],
  imports:[{id:"basemap",url:"mapbox://styles/mapbox/standard",config:{
    lightPreset:"day",theme:"faded",show3dObjects:true,show3dBuildings:true,show3dTrees:true,
    showPointOfInterestLabels:false,showTransitLabels:false,showRoadLabels:true,
    colorLand:"#e9ebe1",colorWater:"#bfdde1",colorGreenspace:"#dae4d1",colorBuildings:"#e4e7df",
    colorRoads:"#fbfbf6",colorMotorways:"#fafbf7",colorRoadLabels:"#7b9296"
  }}]
};
const empty:FeatureCollection={type:"FeatureCollection",features:[]};
const line=(coordinates:Coordinate[],kind:string):Feature<LineString>=>({type:"Feature",properties:{kind},geometry:{type:"LineString",coordinates}});
const point=(coordinates:Coordinate,properties:Record<string,string|number>):Feature<GeoPoint>=>({type:"Feature",properties,geometry:{type:"Point",coordinates}});

function addLayers(map:MapboxMap) {
  map.addSource("routes",{type:"geojson",data:empty});
  map.addSource("telemetry",{type:"geojson",data:empty});
  map.addLayer({id:"route-casing",type:"line",source:"routes",layout:{"line-cap":"round","line-join":"round"},
    paint:{"line-color":"white","line-width":10,"line-emissive-strength":.85}});
  for (const [kind,color,width] of [["plan","#2162f3",5],["actual","#0d6570",4],["deviation","#e64043",6]] as const) {
    map.addLayer({id:"route-"+kind,type:"line",source:"routes",filter:["==",["get","kind"],kind],
      layout:{"line-cap":"round","line-join":"round"},paint:{"line-color":color,"line-width":width,"line-emissive-strength":.88}});
  }
  map.addSource("shelter",{type:"model",models:{shelter:{uri:"/models/park-za-saymoy-shelter.glb",position:shelter,orientation:[0,0,76]}}} as ModelSourceSpecification);
  map.addLayer({id:"shelter-3d",type:"model",source:"shelter",paint:{"model-type":"common-3d","model-translation":[0,0,.035]}});
  map.addLayer({id:"route-stops",type:"circle",source:"telemetry",filter:["==",["get","kind"],"stop"],
    paint:{"circle-radius":4.5,"circle-color":"white","circle-stroke-width":2,"circle-stroke-color":"#2162f3","circle-emissive-strength":.9}});
  map.addLayer({id:"route-events",type:"circle",source:"telemetry",filter:["==",["get","kind"],"event"],
    paint:{"circle-radius":8.5,"circle-color":["get","color"],"circle-stroke-width":3,"circle-stroke-color":"white","circle-emissive-strength":.9}});
  map.addLayer({id:"vehicle-points",type:"circle",source:"telemetry",filter:["==",["get","kind"],"vehicle"],
    paint:{"circle-radius":["case",["==",["get","selected"],1],7,4],"circle-color":["get","color"],"circle-stroke-color":"white","circle-stroke-width":1.5,"circle-emissive-strength":.9}});
  map.addLayer({id:"vehicle-labels",type:"symbol",source:"telemetry",
    filter:["any",["==",["get","selected"],1],["==",["get","kind"],"event"]],
    layout:{"text-field":["get","label"],"text-size":13,"text-offset":[0,-1.35],"text-anchor":"bottom","text-allow-overlap":true},
    paint:{"text-color":"#162b39","text-halo-color":"#ffffff","text-halo-width":2,"text-emissive-strength":.9}});
}

function cameraTo(map:MapboxMap,focus:Coordinate,altitude:number,mode3d:boolean) {
  const pitch=mode3d?preferredPitch:0;
  const bearing=map.getBearing();
  const target=mapboxgl.MercatorCoordinate.fromLngLat(focus,0);
  const scale=target.meterInMercatorCoordinateUnits();
  const angle=bearing*Math.PI/180;
  const offset=altitude*Math.tan(pitch*Math.PI/180)*scale;
  const camera=map.getFreeCameraOptions();
  camera.position=new mapboxgl.MercatorCoordinate(target.x-Math.sin(angle)*offset,target.y+Math.cos(angle)*offset,altitude*scale);
  camera.setPitchBearing(pitch,bearing);
  map.setFreeCameraOptions(camera);
}

export default function MapScene({page}:{page:string}) {
  const container=useRef<HTMLDivElement>(null);
  const instance=useRef<MapboxMap|null>(null);
  const lastFocus=useRef<object|null>(null);
  const [ready,setReady]=useState(false);
  const [startup,setStartup]=useState("");
  const {run,draft,selected,setSelected,altitude,setAltitude,mode3d,focus,report,cursor}=useSession();
  const latest=useRef({setSelected,altitude,setAltitude,mode3d});
  useEffect(()=>{latest.current={setSelected,altitude,setAltitude,mode3d};},[setSelected,altitude,setAltitude,mode3d]);
  const runScenario=run.scenario;
  const mapScenario=page==="/simulator"?draft:runScenario;
  const route=getRoute(mapScenario.route);
  const stops=useMemo(()=>plannedStops(mapScenario),[mapScenario]);
  const selectedRows=run.fleet[selected];
  const active=lastPoint(selectedRows??[],cursor);
  const mapCursor=page==="/trips"?Infinity:cursor;
  const preview=page==="/simulator"&&(run.source!=="simulation" || draft.route!==runScenario.route);
  const lines=useMemo<FeatureCollection>(()=>{
    const features:Feature[]=[line(route.shape,"plan")];
    if(selectedRows && !preview) {
      const withoutOutliers=new Set(report.detected.filter(e=>e.kind==="outlier").map(e=>e.from));
      for(const segment of trackSegments(observedEvent(selectedRows,mapCursor),withoutOutliers)) features.push(line(segment,"actual"));
      for(const event of report.detected.filter(e=>e.kind==="deviation")) {
        const until=lastPoint(selectedRows,mapCursor);
        if(!until || event.from>until.timestamp) continue;
        const seconds=Math.max(.001,Date.parse(event.to)-Date.parse(event.from));
        const ratio=Math.min(1,(Date.parse(until.timestamp)-Date.parse(event.from))/seconds);
        const shown=event.track.slice(0,Math.max(1,1+Math.floor(ratio*(event.track.length-1))));
        if(shown.length>=2) features.push(line(shown,"deviation"));
      }
    }
    return {type:"FeatureCollection",features};
  },[route.shape,selectedRows,preview,report.detected,mapCursor]);
  const points=useMemo<FeatureCollection>(()=>{
    const features:Feature[] = stops.map(s=>point(s.position,{kind:"stop",label:s.name}));
    if(page==="/simulator") for(const [index,event] of draft.events.entries()) {
      features.push(point(eventPosition(draft,event),{kind:"event",label:(index+1)+". "+labels[event.kind],color:"#e6a326"}));
    }
    if(!preview && page!=="/trips") for(const [id,rows] of Object.entries(run.fleet)) {
      const p=lastPoint(rows,cursor);
      if(p) features.push(point(coordinate(p),{kind:"vehicle",id,label:id,selected:id===selected?1:0,color:cursor-p.second>42?"#c98a1b":"#2162f3"}));
    }
    if(!preview && page!=="/simulator") for(const e of report.detected) {
      if(e.kind==="deviation" && (page==="/trips" || (active && e.from<=active.timestamp))) {
        const shown=page==="/trips" || (active && active.timestamp>=e.to)?e.position:active?coordinate(active):e.position;
        features.push(point(shown,{kind:"event",label:page==="/trips"?e.distance+" м":"Сход с маршрута",color:"#e64043"}));
      }
    }
    return {type:"FeatureCollection",features};
  },[stops,page,draft,run.fleet,cursor,selected,preview,report.detected,active]);

  useEffect(()=>{
    if(!container.current || !token) return;
    if(!mapboxgl.supported()) {setStartup("Для 3D-карты нужен браузер с WebGL 2.");return;}
    let fallback=false;
    let loaded=false;
    const map=new mapboxgl.Map({container:container.current,accessToken:token,style:endpoint||defaultStyle,
      center:initial,zoom:18,pitch:preferredPitch,bearing:-15,projection:"mercator",language:"ru",antialias:true,
      maxZoom:22,minZoom:14,minPitch:0,maxPitch:65,scrollZoom:false,boxZoom:false,doubleClickZoom:false,
      touchZoomRotate:false,touchPitch:false,keyboard:false,dragRotate:false});
    instance.current=map;
    // Широкий угол показывает больше квартала при той же физической высоте.
    map.setVerticalFieldOfView(58);
    function keepPhysicalHeight() {
      if(!loaded) return;
      const height=latest.current.altitude;
      const actual=map.getFreeCameraOptions().position?.toAltitude();
      if(actual===undefined || Math.abs(actual-height)>.2) {
        cameraTo(map,map.getCenter().toArray(),height,latest.current.mode3d);
      }
    }
    map.on("resize",keepPhysicalHeight);
    map.on("moveend",keepPhysicalHeight);
    map.on("style.load",()=>{
      addLayers(map);
      loaded=true;
      setReady(true);
      setStartup("");
    });
    map.on("error",event=>{
      if(loaded) return;
      if(endpoint && !fallback) {fallback=true;map.setStyle(defaultStyle);return;}
      setStartup("Карта недоступна. Проверьте соединение и настройки Mapbox.");
      console.warn("Ошибка загрузки базовой карты",event.error.name);
    });
    map.on("click","vehicle-points",event=>{
      const id=event.features?.[0]?.properties?.id;
      if(typeof id==="string") latest.current.setSelected(id);
    });
    const canvas=map.getCanvas();
    function wheel(event:WheelEvent) {
      event.preventDefault();
      if(!event.deltaY) return;
      const {altitude,setAltitude}=latest.current;
      setAltitude(Math.min(90,Math.max(30,altitude+Math.sign(event.deltaY)*15)));
    }
    canvas.addEventListener("wheel",wheel,{passive:false});
    return ()=>{canvas.removeEventListener("wheel",wheel);map.remove();instance.current=null;};
  },[]);

  useEffect(()=>{
    const map=instance.current;
    if(!map || !ready) return;
    const next=focus && focus!==lastFocus.current?focus.position:map.getCenter().toArray();
    lastFocus.current=focus;
    cameraTo(map,next,altitude,mode3d);
    for(const layerId of [bus,"shelter-3d"]) if(map.getLayer(layerId)) {
      map.setLayoutProperty(layerId,"visibility",mode3d?"visible":"none");
    }
    try {map.setConfigProperty("basemap","show3dObjects",mode3d);} catch { /* Другие стили могут не импортировать Standard. */ }
  },[altitude,mode3d,focus,ready]);

  useEffect(()=>{
    const map=instance.current;
    if(!map || !ready) return;
    (map.getSource("routes") as GeoJSONSource).setData(lines);
    (map.getSource("telemetry") as GeoJSONSource).setData(points);
  },[ready,lines,points]);

  useEffect(()=>{
    const map=instance.current;
    if(!map || !ready) return;
    if(!active || preview || page==="/trips" || !mode3d) {
      if(map.getLayer(bus)) map.setLayoutProperty(bus,"visibility","none");
      return;
    }
    const models={bus:{uri:"/models/surgut-bus.glb",position:coordinate(active),orientation:[0,0,active.course-90] as [number,number,number]}};
    if(!map.getSource(busSource)) {
      map.addSource(busSource,{type:"model",models} as ModelSourceSpecification);
      map.addLayer({id:bus,source:busSource,type:"model",paint:{"model-type":"common-3d"}});
    } else {
      // Источник model обновляет положение без пересоздания загруженного GLB.
      const source=map.getSource(busSource) as import("mapbox-gl").ModelSource;
      source.setModels(models);
      map.setLayoutProperty(bus,"visibility","visible");
    }
  },[ready,active,preview,mode3d,page]);

  return <>
    <div className="map-canvas" ref={container} aria-label="Интерактивная карта Сургута"/>
    {(!token || startup || !ready) && <div className="glass map-status" role="status">{!token?"Для карты задайте публичный токен Mapbox.":startup||"Загружается карта Сургута…"}</div>}
  </>;
}
