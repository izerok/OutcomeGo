import {test,expect} from "bun:test";
import {createPrismaClient} from "@outcomego/db";
import {MachineService} from "../src/services/machine-service";
import {MachineDirectory} from "../../computer/src/machine-directory";
import type {HostMachineGrantService} from "../src/services/execution-environment";
test.skipIf(!process.env.OUTCOMEGO_TEST_DATABASE_URL)("registered machines survive disconnects and route selected computers",async()=>{
 const db=createPrismaClient(process.env.OUTCOMEGO_TEST_DATABASE_URL!);
 const id=crypto.randomUUID();let online=true;
 const bridge=Bun.serve({hostname:"127.0.0.1",port:0,fetch(request){expect(request.headers.get("authorization")).toBe("Bearer fixture");return online ? Response.json({machines:[{machineId:id,label:"Fixture laptop",}]}) : new Response(null,{status:503});}});
 const service=new MachineService(db,"fixture");
 const api=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request){const path=new URL(request.url).pathname;if(path.endsWith("/observe"))return Response.json(await service.observe(await request.json()));return Response.json(await service.list());}});
 try {
  await service.save({bridgeUrl:bridge.url.origin});
  expect((await service.list(true)).find(row=>row.machineId===id)).toMatchObject({connected:true,label:"Fixture laptop"});
  const directory=new MachineDirectory(api.url.origin,"fixture",bridge.url.origin);
  expect(await directory.endpoint(id)).toBe(bridge.url.origin);
  await expect(directory.endpoint("unregistered-computer")).rejects.toThrow("ListMachines");
  expect(await directory.endpoint(undefined)).toBe(bridge.url.origin);
  expect((await directory.list()).find(row=>row.machineId===id)).toMatchObject({connected:true});
  online=false;
  expect((await directory.list()).find(row=>row.machineId===id)).toMatchObject({connected:false,label:"Fixture laptop"});
  expect(await db.hostMachine.count({where:{machineId:id}})).toBe(1);
  await db.hostMachine.update({where:{machineId:id},data:{enabled:false}});
  await expect(directory.endpoint(id)).rejects.toThrow("disabled");
  await expect(service.save({bridgeUrl:"file:///etc"})).rejects.toThrow("HTTP");
 }finally{service.relay.close();bridge.stop(true);api.stop(true);await service.remove(id);await db.$disconnect();}
});

test.skipIf(!process.env.OUTCOMEGO_TEST_DATABASE_URL)("auth-disabled enrollment is rejected after required authentication is enabled",async()=>{
 const db=createPrismaClient(process.env.OUTCOMEGO_TEST_DATABASE_URL!);
 const disabled=new MachineService(db,"fixture",undefined,undefined,true),required=new MachineService(db,"fixture");
 const machineId=crypto.randomUUID();
 try{
  const result=await disabled.enroll({machineId,label:"Local fixture",},null);
  const request=new Request("http://fixture/channel",{headers:{authorization:`Bearer ${result.credential}`,"x-outcomego-machine-id":machineId}});
  expect((await disabled.authenticate(request)).machineId).toBe(machineId);
  await expect(required.authenticate(request)).rejects.toThrow("no longer authorized");
  await expect(required.assertRoutable(machineId)).rejects.toThrow("not available");
 }finally{disabled.relay.close();required.relay.close();await db.hostMachine.deleteMany({where:{machineId}});await db.$disconnect();}
});

test.skipIf(!process.env.OUTCOMEGO_TEST_DATABASE_URL)("Messages runs on a connected Mac that turned it on and fails over when one sleeps",async()=>{
 const db=createPrismaClient(process.env.OUTCOMEGO_TEST_DATABASE_URL!);
 const service=new MachineService(db,"fixture",undefined,undefined,true);
 const air:string=crypto.randomUUID(),mini:string=crypto.randomUUID(),phone:string=crypto.randomUUID();
 const ready={enabled:true,fullDiskAccess:true,automation:"granted",contacts:"granted"};
 let preferred:string|null=null;
 (service as unknown as {preferred:()=>Promise<{machineId:string|null}>}).preferred=async()=>({machineId:preferred});
 const pick=(machineId?:string)=>service.messagesMachine(crypto.randomUUID() as string,undefined,machineId).then(row=>row.label);
 try{
  for(const [machineId,label] of [[air,"MacBook Air"],[mini,"Mac mini"],[phone,"Linux box"]] as const){await service.enroll({machineId,label},null);service.relay.connect(machineId);}
  await expect(pick()).rejects.toThrow("No Mac with Messages turned on is connected");
  await service.heartbeat(air,{label:"MacBook Air",messages:ready});
  await service.heartbeat(mini,{label:"Mac mini",messages:{...ready,enabled:false}});
  await service.heartbeat(phone,{label:"Linux box"});
  expect((await service.list()).filter(row=>[air,mini,phone].includes(row.machineId)).map(row=>row.messages).sort()).toEqual(["off","ready","unavailable"]);
  expect(await pick()).toBe("MacBook Air");
  await expect(pick(mini)).rejects.toThrow("Messages is turned off on Mac mini");
  service.relay.disconnect(air);
  await expect(pick()).rejects.toThrow("Messages is turned off on every connected Mac");
  service.relay.connect(air);
  await expect(pick(phone)).rejects.toThrow("isn't a Mac");
  await service.heartbeat(mini,{label:"Mac mini",messages:{...ready,fullDiskAccess:false}});
  expect((await service.list()).find(row=>row.machineId===mini)?.messages).toBe("needs_permission");
  await service.heartbeat(mini,{label:"Mac mini",messages:ready});
  // Two ready Macs: the one the user last wrote from, else ask which.
  await expect(pick()).rejects.toThrow("more than one connected Mac");
  preferred=air;
  expect(await pick()).toBe("MacBook Air");
  expect(await pick(mini)).toBe("Mac mini");
  // The Air sleeps: its channel closes and the Mac mini takes over.
  service.relay.disconnect(air);
  expect(await pick()).toBe("Mac mini");
  await expect(pick(air)).rejects.toThrow("MacBook Air is offline");
  service.relay.disconnect(mini);
  await expect(pick()).rejects.toThrow("No Mac with Messages turned on is connected");
  await expect(pick(crypto.randomUUID())).rejects.toThrow("Call ListMachines");

  // Send rules belong to one Mac and end when its Messages switch flips.
  expect(await service.messagesSendAllowed(air,"+15555550100")).toBe(false);
  await service.allowMessagesRecipient(air,"Alex@Example.com","Alex");
  expect(await service.messagesSendAllowed(air,"alex@example.com")).toBe(true);
  expect(await service.messagesSendAllowed(mini,"alex@example.com")).toBe(false);
  await service.updateMessagesSettings(mini,{sendWithoutAsking:true});
  expect(await service.messagesSendAllowed(mini,undefined)).toBe(true);
  expect((await service.messagesSettings(air)).allowedRecipients).toEqual([{recipient:"alex@example.com",recipientName:"Alex"}]);
  await service.heartbeat(air,{label:"MacBook Air",messages:{...ready,enabled:false}});
  await service.heartbeat(air,{label:"MacBook Air",messages:ready});
  expect(await service.messagesSettings(air)).toMatchObject({sendWithoutAsking:false,allowedRecipients:[]});
  expect(await service.messagesSendAllowed(air,"alex@example.com")).toBe(false);
  await service.updateMessagesSettings(air,{removeRecipient:"nobody"});

  // Removing a computer forgets it, rules included.
  await service.remove(mini);
  expect(await db.hostMachine.count({where:{machineId:mini}})).toBe(0);
 }finally{service.relay.close();await db.hostMachine.deleteMany({where:{machineId:{in:[air,mini,phone]}}});await db.$disconnect();}
});

test.skipIf(!process.env.OUTCOMEGO_TEST_DATABASE_URL)("HostScreen picks a connected Mac with screen control on and is refused in enterprise spaces",async()=>{
 const db=createPrismaClient(process.env.OUTCOMEGO_TEST_DATABASE_URL!);
 const service=new MachineService(db,"fixture",undefined,undefined,true);
 let enterprise=false;
 service.setGrantGuard({isEnterpriseMode:()=>enterprise,onRevoke:()=>{},revokeAllForMachine:async()=>{}} as unknown as HostMachineGrantService);
 const air:string=crypto.randomUUID(),mini:string=crypto.randomUUID(),old:string=crypto.randomUUID(),gone:string=crypto.randomUUID();
 const ready={enabled:true,screenRecording:true,accessibility:true};
 let preferred:string|null=null;
 (service as unknown as {preferred:()=>Promise<{machineId:string|null}>}).preferred=async()=>({machineId:preferred});
 const pick=(machineId?:string)=>service.screenMachine(crypto.randomUUID() as string,undefined,machineId).then(row=>row.label);
 const states=async()=>Object.fromEntries((await service.list()).filter(row=>[air,mini,old,gone].includes(row.machineId)).map(row=>[row.label,row.screen]));
 const code=(promise:Promise<unknown>)=>promise.then(()=>"resolved",(error:{code?:string})=>error.code);
 try{
  for(const [machineId,label] of [[air,"MacBook Air"],[mini,"Mac mini"],[old,"Old app"],[gone,"Disabled Mac"]] as const){await service.enroll({machineId,label},null);service.relay.connect(machineId);}
  // No Mac reported screen control yet: every connected one is unavailable.
  expect(await code(pick())).toBe("screen_machine_offline");
  await expect(pick()).rejects.toThrow("No Mac with screen control turned on is connected");

  await service.heartbeat(air,{label:"MacBook Air",screen:ready});
  await service.heartbeat(mini,{label:"Mac mini",screen:{...ready,enabled:false}});
  await service.heartbeat(old,{label:"Old app",messages:{enabled:true,fullDiskAccess:true}});
  await service.heartbeat(gone,{label:"Disabled Mac",screen:ready});
  await service.setEnabled(gone,false);
  expect(await states()).toEqual({"MacBook Air":"ready","Mac mini":"off","Old app":"unavailable","Disabled Mac":"ready"});
  expect((await service.list()).find(row=>row.machineId===air)).toMatchObject({screen:"ready",screenPermissions:{screenRecording:true,accessibility:true}});

  // The only usable Mac is chosen; the named ones fail with their reason and the roster.
  expect(await pick()).toBe("MacBook Air");
  expect(await code(pick(crypto.randomUUID()))).toBe("screen_machine_unknown");
  await expect(pick(crypto.randomUUID())).rejects.toThrow("Call ListMachines");
  expect(await code(pick(gone))).toBe("screen_machine_disabled");
  expect(await code(pick(old))).toBe("screen_machine_unsupported");
  await expect(pick(old)).rejects.toThrow("Old app (");
  expect(await code(pick(mini))).toBe("screen_machine_off");
  await expect(pick(mini)).rejects.toThrow("Screen control is turned off on Mac mini");
  service.relay.disconnect(air);
  expect(await code(pick(air))).toBe("screen_machine_offline");
  await expect(pick(air)).rejects.toThrow("MacBook Air is offline");
  // Only a Mac with screen control off is still connected.
  expect(await code(pick())).toBe("screen_machine_off");
  await expect(pick()).rejects.toThrow("turned off on every connected Mac");
  service.relay.connect(air);
  await expect(code(service.screenMachine(crypto.randomUUID(),undefined,"m".repeat(129)))).resolves.toBe("machine_context_invalid");

  // Missing screen recording still routes (the desktop asks for it); missing accessibility stays ready.
  await service.heartbeat(mini,{label:"Mac mini",screen:{...ready,screenRecording:false}});
  expect((await states())["Mac mini"]).toBe("needs_permission");
  expect(await pick(mini)).toBe("Mac mini");
  await service.heartbeat(mini,{label:"Mac mini",screen:{...ready,accessibility:false}});
  expect((await states())["Mac mini"]).toBe("ready");
  // Two usable Macs: the one the user last wrote from, else ask which.
  expect(await code(pick())).toBe("screen_machine_ambiguous");
  await expect(pick()).rejects.toThrow("more than one connected Mac");
  preferred=mini;
  expect(await pick()).toBe("Mac mini");
  expect(await pick(air)).toBe("MacBook Air");
  service.relay.disconnect(mini);
  expect(await pick()).toBe("MacBook Air");
  service.relay.disconnect(air);
  service.relay.disconnect(old);
  expect(await code(pick())).toBe("screen_machine_offline");
  await expect(pick()).rejects.toThrow("No Mac with screen control turned on is connected");
  service.relay.connect(air);
  service.relay.connect(mini);
  service.relay.connect(old);

  // An older app's heartbeat without `screen` clears what an earlier one reported.
  await service.heartbeat(mini,{label:"Mac mini"});
  expect((await states())["Mac mini"]).toBe("unavailable");
  expect((await service.list()).find(row=>row.machineId===mini)?.screenPermissions).toBeNull();
  // Messages state is reported independently of screen control.
  expect((await service.list()).find(row=>row.machineId===old)?.messages).toBe("ready");

  // Enterprise spaces never offer screen control: refused, listed as unavailable, heartbeats ignored.
  enterprise=true;
  expect(await code(pick())).toBe("screen_space_unsupported");
  expect(await code(pick(air))).toBe("screen_space_unsupported");
  expect(Object.values(await states()).every(state=>state==="unavailable")).toBe(true);
  expect((await service.list()).find(row=>row.machineId===air)?.screenPermissions).toBeNull();
  await service.heartbeat(mini,{label:"Mac mini",screen:ready});
  expect((await db.hostMachine.findUnique({where:{machineId:mini}}))?.screenPermissions).toBeNull();
  enterprise=false;
  expect((await states())["MacBook Air"]).toBe("ready");
 }finally{service.relay.close();await db.hostMachine.deleteMany({where:{machineId:{in:[air,mini,old,gone]}}});await db.$disconnect();}
});

test.skipIf(!process.env.OUTCOMEGO_TEST_DATABASE_URL)("hardwareFingerprint deduplicates re-enrollments, preserves relations, tracks deviceKind, and supports cleanup",async()=>{
 const db=createPrismaClient(process.env.OUTCOMEGO_TEST_DATABASE_URL!);
 const service=new MachineService(db,"fixture",undefined,undefined,true);
 const oldMac=crypto.randomUUID(),newMac=crypto.randomUUID(),otherMac=crypto.randomUUID();
 const legacyDupA=crypto.randomUUID(),legacyDupB=crypto.randomUUID(),phone=crypto.randomUUID();
 const fpA="a".repeat(64),fpB="b".repeat(64),fpPhone="c".repeat(64);
 const createdIds=[oldMac,newMac,otherMac,legacyDupA,legacyDupB,phone];
 const browserSettingsId=`test-browser-net-${crypto.randomUUID()}`;
 try{
  // 1. Old desktop enrolls with fingerprint fpA, configures Messages + BrowserNetwork, and connects.
  await service.enroll({machineId:oldMac,label:"Jackson-MacMN.local",deviceKind:"desktop",hardwareFingerprint:fpA},null);
  service.relay.connect(oldMac);
  await service.heartbeat(oldMac,{label:"Jackson-MacMN.local",messages:{enabled:true,fullDiskAccess:true,automation:"granted",contacts:"granted"}});
  await service.allowMessagesRecipient(oldMac,"Alex@Example.com","Alex");
  await service.updateMessagesSettings(oldMac,{sendWithoutAsking:true});
  await db.browserNetworkSettings.create({data:{id:browserSettingsId,mode:"device",machineId:oldMac,sourceOrder:[oldMac,"server"]}});

  // 2. Same physical Mac re-enrolls with a new UUID and the same hardwareFingerprint -> replaces oldMac.
  await service.enroll({machineId:newMac,label:"Jackson-MacMN.local",deviceKind:"desktop",hardwareFingerprint:fpA},null);
  expect(service.relay.connected(oldMac)).toBe(false);
  expect(await db.hostMachine.findUnique({where:{machineId:oldMac}})).toBeNull();
  expect(await db.hostMachine.findUnique({where:{machineId:newMac}})).not.toBeNull();
  expect(await service.messagesSettings(newMac)).toMatchObject({
   sendWithoutAsking:true,
   allowedRecipients:[{recipient:"alex@example.com",recipientName:"Alex"}],
  });
  expect(await db.browserNetworkSettings.findUnique({where:{id:browserSettingsId}})).toMatchObject({
   machineId:newMac,
   sourceOrder:[newMac,"server"],
  });

  // 3. Mobile device enrolls with deviceKind="mobile" and notes connection time; never leaks fingerprint.
  await service.enroll({machineId:phone,label:"Xiaomi M154FF",deviceKind:"mobile",hardwareFingerprint:fpPhone},null);
  await service.noteConnected(phone);
  service.relay.connect(phone);
  const roster=await service.list();
  const phoneRow=roster.find(row=>row.machineId===phone);
  expect(phoneRow).toMatchObject({deviceKind:"mobile",connected:true,messages:"unavailable"});
  expect(phoneRow?.lastSeenAt).not.toBeNull();
  expect(JSON.stringify(roster)).not.toContain(fpA);
  expect(JSON.stringify(roster)).not.toContain(fpPhone);
  service.relay.disconnect(phone);

  // 4. Disabled device cannot bypass disable by enrolling a fresh UUID with the same hardwareFingerprint.
  await service.setEnabled(phone,false);
  await expect(service.enroll({machineId:crypto.randomUUID(),label:"Xiaomi M154FF",deviceKind:"mobile",hardwareFingerprint:fpPhone},null)).rejects.toThrow("disabled");

  // 5. Cleanup duplicates: removes legacy (no-fingerprint) offline duplicates of an online Mac,
  //    but keeps another physical Mac that has a distinct hardwareFingerprint even with the same label.
  service.relay.connect(newMac);
  await service.enroll({machineId:legacyDupA,label:"Jackson-MacMN.local"},null);
  await service.enroll({machineId:legacyDupB,label:"Jackson-MacMN.local"},null);
  await service.enroll({machineId:otherMac,label:"Jackson-MacMN.local",deviceKind:"desktop",hardwareFingerprint:fpB},null);

  const dupResult=await service.cleanup({mode:"duplicates",excludeMachineId:newMac});
  expect(dupResult.removedMachineIds.sort()).toEqual([legacyDupA,legacyDupB].sort());
  expect(await db.hostMachine.findUnique({where:{machineId:newMac}})).not.toBeNull();
  expect(await db.hostMachine.findUnique({where:{machineId:otherMac}})).not.toBeNull();

  // 6. Cleanup offline: removes offline rows (otherMac, phone) while keeping online/excluded newMac.
  const offlineResult=await service.cleanup({mode:"offline",excludeMachineId:newMac});
  expect(offlineResult.removedMachineIds).toContain(otherMac);
  expect(offlineResult.removedMachineIds).toContain(phone);
  expect(offlineResult.removedMachineIds).not.toContain(newMac);
  expect(await db.hostMachine.findUnique({where:{machineId:newMac}})).not.toBeNull();
 }finally{
  service.relay.close();
  await db.browserNetworkSettings.deleteMany({where:{id:browserSettingsId}});
  await db.hostMachine.deleteMany({where:{machineId:{in:createdIds}}});
  await db.$disconnect();
 }
});
