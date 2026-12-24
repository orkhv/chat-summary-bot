// Rare autonomous characters share a half-hour interval, independent of manual commands.
export async function reserveRareEvent(env,group,now){
  const result=await env.DB.prepare(`INSERT INTO throttles(scope,at) VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET at=excluded.at WHERE throttles.at<=excluded.at-1800`)
    .bind(`${group}:rare_event`,now).run();
  return Number(result.meta?.changes)>0;
}
