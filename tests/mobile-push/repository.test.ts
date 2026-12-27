import { beforeAll, beforeEach, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { friendPassedCopy, friendRequestCopy } from '../../src/modules/notifications/mobile-push.copy.js';
import { sql } from '../../src/db/index.js';
import { mobilePushRepo as repo } from '../../src/modules/notifications/mobile-push.repo.js';
import { decryptPushToken, encryptPushToken, pushTokenFingerprint } from '../../src/modules/notifications/mobile-push.crypto.js';
import { setRewardsEnabledForTests } from '../../src/modules/rewards/rewards.service.js';
import { config, parseConfig } from '../../src/core/config.js';
const alice='11111111-1111-4111-8111-111111111111',bob='22222222-2222-4222-8222-222222222222';
const token='ExpoPushToken[testtoken0123456789]';
const device={expoPushToken:token,platform:'ios' as const,locale:'tr' as const,timezone:'Europe/Istanbul',clientRevision:1};
// Tbilisi, 25 December: the games' day ends at 07:00 on the 26th.
const streakTime=new Date('2026-12-25T16:05:00Z'),dailyTime=new Date('2026-12-25T15:05:00Z');
const tbilisi={...device,timezone:'Asia/Tbilisi'};
beforeAll(async()=>{
  setRewardsEnabledForTests(true);
  const [database]=await sql`SELECT current_database() AS name`;
  if(database.name!=='quizball_push_test_20261007') throw new Error('Refusing a non-isolated push test database');
  // Vanilla CI PostgreSQL has no Supabase client roles. Create only those
  // inert roles after the isolated-database guard, before testing the revokes.
  await sql.unsafe(`DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  END $$;`);
  await sql.unsafe(`CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY,is_ai boolean DEFAULT false,is_seed boolean DEFAULT false,
    is_banned boolean DEFAULT false,is_deleted boolean DEFAULT false,deleted_at timestamptz,pending_deletion_at timestamptz,
    role text DEFAULT 'user');
    ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname text;
    CREATE TABLE IF NOT EXISTS reward_finishes(user_id uuid,kind text,created_at timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS streak_days(user_id uuid,local_day date);
    CREATE TABLE IF NOT EXISTS streak_cover_days(user_id uuid,local_day date);
    CREATE TABLE IF NOT EXISTS streak_ledger(key text);
    CREATE TABLE IF NOT EXISTS streak_profiles(user_id uuid,freezes int DEFAULT 0,lost_run_end date);
    CREATE TABLE IF NOT EXISTS sky_shot_days(day date);
    CREATE TABLE IF NOT EXISTS friend_requests(id uuid PRIMARY KEY,sender_user_id uuid,receiver_user_id uuid,status text);
    CREATE TABLE IF NOT EXISTS lobby_challenge_invitations(id uuid PRIMARY KEY,from_user_id uuid,to_user_id uuid,status text);
    ALTER TABLE lobby_challenge_invitations ADD COLUMN IF NOT EXISTS lobby_id uuid;
    CREATE TABLE IF NOT EXISTS lobbies(id uuid PRIMARY KEY,host_user_id uuid,status text);
    CREATE TABLE IF NOT EXISTS friendships(user_low_id uuid,user_high_id uuid);
    CREATE TABLE IF NOT EXISTS wl_tournaments(config jsonb,status text,qualifier_starts_at timestamptz);
    CREATE TABLE IF NOT EXISTS seasons(id int,status text);
    CREATE TABLE IF NOT EXISTS game_ratings(subject_id uuid,game_key text,season_id int,rp int,placement_played int);
    CREATE TABLE IF NOT EXISTS rating_changes(source text,match_id uuid,rated_user_id uuid,subject_kind text,game_key text,season_id int,old_rp int,new_rp int,placement_game_no int);
    CREATE TABLE IF NOT EXISTS daily_challenge_reminders(user_id uuid,status text,sent_at timestamptz);`);
  // Run all regular tests against main's schema, which has no partner column.
  await sql.unsafe('ALTER TABLE users DROP COLUMN IF EXISTS partner_slug');
  // This database is disposable and was created solely for this test suite.
  // Rebuild just the named test tables so each run exercises the exact migration.
  await sql.unsafe('DROP TABLE IF EXISTS mobile_push_jobs,mobile_push_events,mobile_push_campaigns,mobile_push_consent_log,mobile_push_preferences,mobile_push_devices,mobile_push_provider_state CASCADE');
  await sql.unsafe(await readFile(new URL('../../supabase/migrations/20261007080112_mobile_push_delivery.sql',import.meta.url),'utf8'));
  await sql.unsafe(`ALTER TABLE mobile_push_devices DROP CONSTRAINT mobile_push_devices_locale_check;`);
  const friends=await readFile(new URL('../../supabase/migrations/20261226260000_mobile_push_friends_and_streak.sql',import.meta.url),'utf8');
  await sql.begin(async tx=>{await tx.unsafe(friends);});
  const passed=await readFile(new URL('../../supabase/migrations/20261228110000_mobile_push_passed_and_show.sql',import.meta.url),'utf8');
  await sql.begin(async tx=>{await tx.unsafe(passed);});
});
beforeEach(async()=>{
  await sql.unsafe(`TRUNCATE mobile_push_jobs,mobile_push_events,mobile_push_campaigns,mobile_push_consent_log,
    mobile_push_preferences,mobile_push_devices,mobile_push_provider_state,users,daily_challenge_reminders,
    reward_finishes,streak_days,streak_cover_days,streak_profiles,sky_shot_days,friend_requests,lobby_challenge_invitations,lobbies,friendships,wl_tournaments,seasons,game_ratings,rating_changes CASCADE`);
  await sql`INSERT INTO users(id) VALUES(${alice}),(${bob})`;
});
afterAll(async()=>{await sql.end({timeout:2});});

it('registers atomically, encrypts tokens, and defaults marketing consent off',async()=>{
  await Promise.all(Array.from({length:4},()=>repo.register(alice,device)));
  const rows=await sql`SELECT * FROM mobile_push_devices`;
  expect(rows).toHaveLength(1);expect(rows[0].token_encrypted).not.toContain(token);
  expect(decryptPushToken(rows[0].token_encrypted)).toBe(token);
  expect(await repo.getPreferences(alice)).toEqual({matchInvitesEnabled:false,dailyRemindersEnabled:false,newGamesEnabled:false,streakRemindersEnabled:false,friendRequestsEnabled:false,friendPassedEnabled:false,showRemindersEnabled:false,dailyReminderHour:19,timezone:'Europe/Istanbul'});
});
it('queues self-test notifications for the current Home catalogue', async () => {
  await repo.register(alice, device);
  expect(await repo.queueTest(alice)).toEqual({ queued: 1 });
  const job = await repo.claim();
  expect(await repo.payload(job!)).toMatchObject({ category: 'test', route: '/(tabs)', user_id: alice });
});
it('normalizes legacy campaign destinations without resurrecting the daily hub', async () => {
  await repo.register(alice, device);
  await repo.updatePreferences(alice, { newGamesEnabled: true });
  await repo.queueCampaign(alice, { campaignId: '33333333-3333-4333-8333-333333333333',
    title: { en: 'Game', ka: 'თამაში', es: 'Juego', tr: 'Oyun' },
    body: { en: 'Play', ka: 'ითამაშე', es: 'Juega', tr: 'Oyna' },
    route: '/(app)/daily/challenges', confirmSend: true });
  expect(await sql`SELECT route FROM mobile_push_campaigns`).toEqual([{ route: '/(tabs)' }]);
  expect(await repo.payload((await repo.claim())!)).toMatchObject({ category: 'new_games', route: '/(tabs)' });
});
it('works without a partner column and still excludes optional staging partner identities',async()=>{
  await repo.register(alice,device);await repo.updatePreferences(alice,{newGamesEnabled:true});
  expect(await repo.previewCampaign()).toMatchObject({users:1,devices:1});
  await repo.queueTest(alice);const job=await repo.claim();expect(await repo.payload(job!)).not.toBeNull();
  await sql.unsafe('ALTER TABLE users ADD COLUMN partner_slug text');
  try {
    await sql`UPDATE users SET partner_slug='partner-test' WHERE id=${alice}`;
    expect(await repo.previewCampaign()).toMatchObject({users:0,devices:0});
    expect(await repo.payload(job!)).toBeNull();
  } finally { await sql.unsafe('ALTER TABLE users DROP COLUMN partner_slug'); }
});
it('credential deferral keeps the job retryable without consuming transient-send attempts',async()=>{
  await repo.register(alice,device);await repo.queueTest(alice);const job=await repo.claim();
  await repo.defer(job!,1800,'InvalidCredentials');
  const [row]=await sql`SELECT status,attempts,error_code,next_attempt_at>now() AS delayed FROM mobile_push_jobs`;
  expect(row).toMatchObject({status:'pending',attempts:0,error_code:'InvalidCredentials',delayed:true});
});
it('caps each user at five active tokens even with concurrent registration',async()=>{
  const results=await Promise.allSettled(Array.from({length:9},(_,i)=>repo.register(alice,{...device,expoPushToken:`ExpoPushToken[testdevice0000000${i}]`})));
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(5);
  const [count]=await sql`SELECT count(*)::int AS n FROM mobile_push_devices WHERE active`;expect(count.n).toBe(5);
});
it('A → B → A device reassignment invalidates old jobs and stale receipt disable',async()=>{
  await repo.register(alice,device);await repo.queueTest(alice);
  const old=await repo.claim();expect(old).not.toBeNull();
  await repo.register(bob,{...device,clientRevision:2});await repo.register(alice,{...device,clientRevision:3});
  expect(await repo.payload(old!)).toBeNull();await repo.disable(old!);
  const [row]=await sql`SELECT active,generation,user_id FROM mobile_push_devices`;
  expect(row.active).toBe(true);expect(Number(row.generation)).toBe(3);expect(row.user_id).toBe(alice);
});
it('unregister affects only its owner; opt-out cancels pending marketing and logs consent',async()=>{
  await repo.register(alice,device);await repo.unregister(bob,{expoPushToken:token,platform:'ios',clientRevision:2});
  const [row]=await sql`SELECT active FROM mobile_push_devices`;expect(row.active).toBe(true);
  await repo.updatePreferences(alice,{newGamesEnabled:true});
  await repo.queueCampaign(alice,{campaignId:'33333333-3333-4333-8333-333333333333',title:{en:'New game',ka:'თამაში',es:'Juego',tr:'Oyun'},body:{en:'Play',ka:'ითამაშე',es:'Juega',tr:'Oyna'},route:'/(tabs)',confirmSend:true});
  const job=await repo.claim();expect(await repo.payload(job!)).not.toBeNull();
  await repo.updatePreferences(alice,{newGamesEnabled:false});expect(await repo.payload(job!)).toBeNull();
  const jobs=await sql`SELECT status FROM mobile_push_jobs`;expect(jobs[0].status).toBe('cancelled');
  const consent=await sql`SELECT choices FROM mobile_push_consent_log ORDER BY id`;expect(consent).toHaveLength(2);
});
it('queues one reminder per player and day, for every phone',async()=>{
  await repo.register(alice,tbilisi);
  await repo.register(alice,{...tbilisi,expoPushToken:'ExpoPushToken[testseconddevice000]'});
  await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  await Promise.all([repo.queueReminders(undefined,dailyTime),repo.queueReminders(undefined,dailyTime)]);
  const events=await sql`SELECT * FROM mobile_push_events`;const jobs=await sql`SELECT * FROM mobile_push_jobs`;
  expect(events).toHaveLength(1);expect(jobs).toHaveLength(2);
  expect(events[0].route).toBe('/(tabs)');
});
it('suppresses played-day reminders and recent email reminders',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  await sql`INSERT INTO reward_finishes VALUES(${alice},'daily',${dailyTime})`;
  await repo.queueReminders(undefined,dailyTime);expect(await sql`SELECT * FROM mobile_push_events`).toHaveLength(0);
  await sql`DELETE FROM reward_finishes`;
  await sql`INSERT INTO daily_challenge_reminders VALUES(${alice},'sent',${dailyTime})`;
  await repo.queueReminders(undefined,dailyTime);expect(await sql`SELECT * FROM mobile_push_events`).toHaveLength(0);
});
it('never reminds at night, whatever hour an older app saved',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true,dailyReminderHour:23});
  const at=async(time:string)=>{await repo.queueReminders(undefined,new Date(time));return (await sql`SELECT 1 FROM mobile_push_events`).length;};
  expect(await at('2026-12-25T16:05:00Z')).toBe(0); // 20:05
  expect(await at('2026-12-25T18:05:00Z')).toBe(0); // 22:05
  expect(await at('2026-12-25T19:05:00Z')).toBe(0); // 23:05
  expect(await at('2026-12-25T17:05:00Z')).toBe(1); // 21:05
});
it('does not remind again of the next day\'s games an hour later, where the games day ends in the evening',async()=>{
  // Denver: the games' day ends at 20:00 local time in winter.
  await repo.register(alice,{...device,timezone:'America/Denver'});await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  const days=async()=>(await sql<{day:string}[]>`SELECT local_day::text AS day FROM mobile_push_events ORDER BY local_day`).map(row=>row.day);
  for(const time of ['2026-12-26T02:05:00Z','2026-12-26T03:05:00Z','2026-12-26T03:55:00Z']) await repo.queueReminders(undefined,new Date(time));
  expect(await days()).toEqual(['2026-12-25']);
  await repo.queueReminders(undefined,new Date('2026-12-27T02:05:00Z'));expect(await days()).toEqual(['2026-12-25','2026-12-26']);
  // At 20:00 itself it is the new day's reminder.
  await sql`TRUNCATE mobile_push_events CASCADE`;await repo.updatePreferences(alice,{dailyReminderHour:20});
  await repo.queueReminders(undefined,new Date('2026-12-26T03:05:00Z'));expect(await days()).toEqual(['2026-12-26']);
});
it('drops a queued daily reminder once today is played',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  await repo.queueReminders(undefined,dailyTime);await sql`UPDATE mobile_push_events SET expires_at=now()+interval '1 hour'`;
  const job=await repo.claim();expect(await repo.payload(job!)).toMatchObject({category:'daily',kind:'daily'});
  await sql`INSERT INTO reward_finishes VALUES(${alice},'daily',now())`;expect(await repo.payload(job!)).toBeNull();
});
it('keeps what is still wanted when another setting changes',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true,friendRequestsEnabled:true});
  await repo.queueReminders(undefined,dailyTime);await sql`UPDATE mobile_push_events SET expires_at=now()+interval '1 hour'`;
  await repo.updatePreferences(alice,{dailyReminderHour:20});await repo.updatePreferences(alice,{friendRequestsEnabled:false});
  const job=await repo.claim();expect(await repo.payload(job!)).toMatchObject({category:'daily'});
  await repo.updatePreferences(alice,{dailyRemindersEnabled:false});await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  expect(await repo.payload(job!)).toBeNull();
});
it('follows the phone to another time zone',async()=>{
  await repo.register(alice,tbilisi);
  await repo.register(alice,{...device,expoPushToken:'ExpoPushToken[testseconddevice000]',timezone:'Europe/Paris'});
  expect((await repo.getPreferences(alice)).timezone).toBe('Asia/Tbilisi');
  await repo.register(alice,{...device,timezone:'America/New_York',clientRevision:2});
  expect((await repo.getPreferences(alice)).timezone).toBe('America/New_York');
});
it('polls ticket receipts after message TTL and fences stale lease settlements',async()=>{
  await repo.register(alice,device);await repo.queueTest(alice);
  const job=await repo.claim();await repo.settle(job!,'ticketed',null,'ticket-123',0);
  await sql`UPDATE mobile_push_jobs SET created_at=now()-interval '25 hours'`;
  await sql`UPDATE mobile_push_events SET expires_at=now()-interval '1 second'`;
  await repo.maintain();const receipt=await repo.claim(true);expect(receipt?.ticket_id).toBe('ticket-123');
  await repo.settle(job!,'failed','STALE');
  const [row]=await sql`SELECT status FROM mobile_push_jobs`;expect(row.status).toBe('ticketed');
  await repo.settle(receipt!,'provider_accepted');
});
it('locks down all seven tables from anonymous/authenticated client roles',async()=>{
  const rows=await sql`SELECT c.relname,c.relrowsecurity,
    has_table_privilege('anon',c.oid,'SELECT') AS anon_read,has_table_privilege('authenticated',c.oid,'SELECT') AS member_read
    FROM pg_class c WHERE c.relname LIKE 'mobile_push_%' AND c.relkind='r'`;
  expect(rows).toHaveLength(7);for(const r of rows){expect(r.relrowsecurity).toBe(true);expect(r.anon_read).toBe(false);expect(r.member_read).toBe(false);}
});
it('does not silently change reminder timezone when another device registers',async()=>{
  await repo.register(alice,device);
  await repo.updatePreferences(alice,{timezone:'Asia/Tbilisi',dailyRemindersEnabled:true});
  const [before]=await sql`SELECT consent_epoch FROM mobile_push_preferences`;
  await repo.register(alice,{...device,timezone:'America/New_York',clientRevision:2});
  expect((await repo.getPreferences(alice)).timezone).toBe('Asia/Tbilisi');
  const [after]=await sql`SELECT consent_epoch FROM mobile_push_preferences`;expect(after.consent_epoch).toBe(before.consent_epoch);
});
it('campaign preview reports daily-capped users and retries do not duplicate a campaign',async()=>{
  await repo.register(alice,device);await repo.updatePreferences(alice,{newGamesEnabled:true});
  expect(await repo.previewCampaign()).toEqual({users:1,devices:1,alreadyCapped:0});
  const campaign={campaignId:'33333333-3333-4333-8333-333333333333',title:{en:'Game',ka:'თამაში',es:'Juego',tr:'Oyun'},body:{en:'Play',ka:'ითამაშე',es:'Juega',tr:'Oyna'},route:'/(tabs)' as const,confirmSend:true as const};
  expect(await repo.queueCampaign(alice,campaign)).toEqual({queued:1,duplicate:false});
  expect(await repo.queueCampaign(alice,campaign)).toEqual({queued:0,duplicate:true});
  expect(await repo.previewCampaign()).toEqual({users:0,devices:0,alreadyCapped:1});
  expect(await repo.queueCampaign(alice,{...campaign,campaignId:'44444444-4444-4444-8444-444444444444'})).toEqual({queued:0,duplicate:false});
});
it('shares provider backoff, pins fingerprint identity, and versions encryption without changing token identity',async()=>{
  await repo.register(alice,device);await repo.backoffProvider('HTTP_429',120);
  expect(await repo.providerBlocked()).toBe(true);
  await repo.ensureProviderKey();expect(await repo.providerBlocked()).toBe(true);
  const original=config.PUSH_TOKEN_ENCRYPTION_KEY, fingerprintKey=config.PUSH_TOKEN_FINGERPRINT_KEY;
  const old=encryptPushToken(token), fingerprint=pushTokenFingerprint(token);
  try {
    config.PUSH_TOKEN_ENCRYPTION_KEY_ID='v2';config.PUSH_TOKEN_ENCRYPTION_KEY='c'.repeat(64);
    config.PUSH_TOKEN_DECRYPTION_KEYS=JSON.stringify({v1:original});
    expect(decryptPushToken(old)).toBe(token);expect(decryptPushToken(encryptPushToken(token))).toBe(token);
    expect(pushTokenFingerprint(token)).toBe(fingerprint);
    config.PUSH_TOKEN_FINGERPRINT_KEY='d'.repeat(64);await expect(repo.ensureProviderKey()).rejects.toThrow('fingerprint key changed');
  } finally { config.PUSH_TOKEN_ENCRYPTION_KEY_ID='v1';config.PUSH_TOKEN_ENCRYPTION_KEY=original;config.PUSH_TOKEN_DECRYPTION_KEYS=undefined;config.PUSH_TOKEN_FINGERPRINT_KEY=fingerprintKey; }
  expect(()=>parseConfig({...process.env,PUSH_TOKEN_ENCRYPTION_KEY:undefined})).toThrow('requires encryption');
  expect(()=>parseConfig({...process.env,PUSH_TEST_USER_IDS:'not-a-uuid'})).toThrow('UUIDs');
});
it('short-lived test delivery is prioritised over campaign backlog',async()=>{
  await repo.register(alice,device);await repo.updatePreferences(alice,{newGamesEnabled:true});
  await repo.queueCampaign(alice,{campaignId:'33333333-3333-4333-8333-333333333333',title:{en:'New',ka:'ახალი',es:'Nuevo',tr:'Yeni'},body:{en:'Play',ka:'ითამაშე',es:'Juega',tr:'Oyna'},route:'/(tabs)',confirmSend:true});
  await repo.queueTest(alice);const job=await repo.claim();expect((await repo.payload(job!))?.category).toBe('test');
});
it('stale leases cannot disable the same device generation; oversized campaign transaction rolls back',async()=>{
  await repo.register(alice,device);await repo.queueTest(alice);const old=await repo.claim();
  await sql`UPDATE mobile_push_jobs SET lease_until=now()-interval '1 second'`;await repo.maintain();
  await sql`UPDATE mobile_push_jobs SET next_attempt_at=now()`;const reclaimed=await repo.claim();
  await repo.disable(old!);let [row]=await sql`SELECT active FROM mobile_push_devices`;expect(row.active).toBe(true);
  await repo.disable(reclaimed!);[row]=await sql`SELECT active FROM mobile_push_devices`;expect(row.active).toBe(false);
  await repo.register(alice,{...device,clientRevision:2});await repo.register(alice,{...device,expoPushToken:'ExpoPushToken[anotherdevice0000000]'});await repo.updatePreferences(alice,{newGamesEnabled:true});
  const max=config.PUSH_CAMPAIGN_MAX_DEVICES;config.PUSH_CAMPAIGN_MAX_DEVICES=1;
  try {await expect(repo.queueCampaign(alice,{campaignId:'33333333-3333-4333-8333-333333333333',title:{en:'New',ka:'ახალი',es:'Nuevo',tr:'Yeni'},body:{en:'Play',ka:'ითამაშე',es:'Juega',tr:'Oyna'},route:'/(tabs)',confirmSend:true})).rejects.toThrow('exceeds');}
  finally{config.PUSH_CAMPAIGN_MAX_DEVICES=max;}
  expect(await sql`SELECT * FROM mobile_push_campaigns`).toHaveLength(0);
  expect(await sql`SELECT * FROM mobile_push_events WHERE category='new_games'`).toHaveLength(0);
});
it('staging reminder queue only creates events for explicit test-account allowlist',async()=>{
  for(const id of [alice,bob]) {await repo.register(id,{...tbilisi,expoPushToken:`ExpoPushToken[device${id.replaceAll('-','')}]`});await repo.updatePreferences(id,{dailyRemindersEnabled:true});}
  await repo.queueReminders([],dailyTime);expect(await sql`SELECT * FROM mobile_push_events`).toHaveLength(0);
  await repo.queueReminders([alice],dailyTime);const events=await sql`SELECT user_id FROM mobile_push_events`;expect(events).toEqual([{user_id:alice}]);
});
it('logout fences a delayed registration even when unregister reaches the server first',async()=>{
  await repo.unregister(alice,{expoPushToken:token,platform:'ios',clientRevision:2});
  expect(await repo.register(alice,device)).toBe(false);
  let [row]=await sql`SELECT active,client_revision FROM mobile_push_devices`;
  expect(row.active).toBe(false);expect(Number(row.client_revision)).toBe(2);
  expect(await repo.register(alice,{...device,clientRevision:3})).toBe(true);
  await repo.unregister(alice,{expoPushToken:token,platform:'ios',clientRevision:2});
  [row]=await sql`SELECT active,client_revision FROM mobile_push_devices`;
  expect(row.active).toBe(true);expect(Number(row.client_revision)).toBe(3);
});

async function streakOf(user:string,days:string[],options:{freezes?:number;lost?:string}={}) {
  for(const day of days) await sql`INSERT INTO streak_days VALUES(${user},${day})`;
  await sql`INSERT INTO streak_profiles VALUES(${user},${options.freezes??0},${options.lost??null})`;
  await sql`INSERT INTO sky_shot_days VALUES('2026-12-25')`;
}
const queued=()=>sql<{user_id:string;category:string;title:Record<string,string>;route:string}[]>`SELECT user_id,category,title,route FROM mobile_push_events ORDER BY user_id`;

it('sends the streak reminder in place of the daily one, once, and never both',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true,streakRemindersEnabled:true});
  await streakOf(alice,['2026-12-22','2026-12-23','2026-12-24']);
  await repo.queueReminders(undefined,dailyTime);expect(await queued()).toEqual([]);
  await repo.queueReminders(undefined,streakTime);await repo.queueReminders(undefined,streakTime);
  const events=await queued();
  expect(events).toMatchObject([{category:'streak',route:'/play/game/sky-shot'}]);
  expect(events[0].title.en).toBe('Keep your 3-day streak');
  await repo.updatePreferences(alice,{dailyReminderHour:20});
  await repo.queueReminders(undefined,streakTime);expect(await queued()).toHaveLength(1);
});
it('reminds a large group in parts: everybody once, each with the right message',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true,streakRemindersEnabled:true,dailyReminderHour:20});
  await sql`INSERT INTO users(id) SELECT gen_random_uuid() FROM generate_series(1,250)`;
  await sql`INSERT INTO mobile_push_preferences SELECT (jsonb_populate_record(p,jsonb_build_object('user_id',u.id))).* FROM mobile_push_preferences p,users u WHERE u.id NOT IN (${alice},${bob})`;
  await sql`INSERT INTO mobile_push_devices SELECT (jsonb_populate_record(d,jsonb_build_object('id',gen_random_uuid(),'user_id',u.id,'token_fingerprint',u.id::text))).*
    FROM mobile_push_devices d,users u WHERE u.id NOT IN (${alice},${bob})`;
  await streakOf(alice,['2026-12-22','2026-12-23','2026-12-24']);
  // One player in the second part fails: the first part stays, in id order, and the next run adds the rest.
  const [broken]=await sql`SELECT id FROM users WHERE id<>${bob} ORDER BY id OFFSET 150 LIMIT 1`;
  await sql.unsafe(`ALTER TABLE mobile_push_events ADD CONSTRAINT one_fails CHECK(user_id<>'${broken.id}')`);
  try{await expect(repo.queueReminders(undefined,streakTime)).rejects.toThrow('one_fails');}
  finally{await sql.unsafe('ALTER TABLE mobile_push_events DROP CONSTRAINT one_fails');}
  const first=await sql`SELECT id FROM users WHERE id<>${bob} ORDER BY id LIMIT 100`;
  expect((await queued()).map(e=>e.user_id)).toEqual(first.map(u=>u.id));
  await Promise.all([repo.queueReminders(undefined,streakTime),repo.queueReminders(undefined,streakTime)]);
  const events=await queued();expect(events).toHaveLength(251);
  expect(events.filter(e=>e.category==='streak')).toMatchObject([{user_id:alice,title:{en:'Keep your 3-day streak'}}]);
  const [jobs]=await sql`SELECT count(*)::int AS n FROM mobile_push_jobs`;expect(jobs.n).toBe(251);
});
it('falls back to the daily reminder when the streak is safe, short, lost or not wanted',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true,streakRemindersEnabled:true});
  const daily=async()=>{await sql`TRUNCATE mobile_push_events CASCADE`;await repo.queueReminders(undefined,dailyTime);return (await queued()).map(e=>e.category);};
  await streakOf(alice,['2026-12-23','2026-12-24','2026-12-25']);expect(await daily()).toEqual(['daily']);
  await sql`TRUNCATE streak_days,streak_profiles`;await streakOf(alice,['2026-12-24']);expect(await daily()).toEqual(['daily']);
  await sql`TRUNCATE streak_days,streak_profiles`;await streakOf(alice,['2026-12-21','2026-12-22']);expect(await daily()).toEqual(['daily']);
  await sql`TRUNCATE streak_days,streak_profiles`;await streakOf(alice,['2026-12-23','2026-12-24'],{lost:'2026-12-24'});expect(await daily()).toEqual(['daily']);
  await sql`UPDATE streak_profiles SET lost_run_end=NULL`;expect(await daily()).toEqual([]);
  await sql`TRUNCATE sky_shot_days`;expect(await daily()).toEqual(['daily']);
  await sql`INSERT INTO sky_shot_days VALUES('2026-12-25')`;
  await repo.updatePreferences(alice,{streakRemindersEnabled:false});expect(await daily()).toEqual(['daily']);
});
it('says so when today takes the streak to a celebrated length',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{streakRemindersEnabled:true});
  await streakOf(alice,['2026-12-19','2026-12-20','2026-12-21','2026-12-22','2026-12-23','2026-12-24']);
  await repo.queueReminders(undefined,streakTime);
  expect((await queued())[0].title.en).toBe('One more day for a 7-day streak');
});
it('counts a missed day the freezes will cover as still in the streak',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{streakRemindersEnabled:true});
  await streakOf(alice,['2026-12-21','2026-12-22','2026-12-23'],{freezes:1});
  await repo.queueReminders(undefined,streakTime);
  expect((await queued())[0].title.en).toBe('Keep your 3-day streak');
});
it('does not remind anybody who already played today or turned reminders off',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  await sql`INSERT INTO reward_finishes VALUES(${alice},'daily','2026-12-25T04:00:00Z')`;
  await repo.queueReminders(undefined,dailyTime);expect(await queued()).toEqual([]);
  // Before 07:00 it was still yesterday's games.
  await sql`UPDATE reward_finishes SET created_at='2026-12-25T02:00:00Z'`;
  await repo.updatePreferences(alice,{dailyRemindersEnabled:false});
  await repo.queueReminders(undefined,dailyTime);expect(await queued()).toEqual([]);
  await repo.updatePreferences(alice,{dailyRemindersEnabled:true});
  await repo.queueReminders(undefined,dailyTime);expect(await queued()).toHaveLength(1);
});
it('drops a queued streak reminder once today counts',async()=>{
  await repo.register(alice,tbilisi);await repo.updatePreferences(alice,{streakRemindersEnabled:true});
  await streakOf(alice,['2026-12-23','2026-12-24']);await repo.queueReminders(undefined,streakTime);
  await sql`UPDATE mobile_push_events SET expires_at=now()+interval '1 hour'`;
  const job=await repo.claim();expect(await repo.payload(job!)).toMatchObject({category:'streak'});
  await sql`INSERT INTO streak_days VALUES(${alice},'2026-12-25')`;expect(await repo.payload(job!)).toBeNull();
});

const awake=async()=>{const [zone]=await sql`SELECT name FROM pg_timezone_names WHERE extract(hour FROM now() AT TIME ZONE name)=14 LIMIT 1`;return zone.name as string;};
const hour=()=>new Date(Date.now()+3_600_000);
const copy=friendRequestCopy('Alma');
it('tells a player about a friend request once per person, while it is still waiting',async()=>{
  await repo.register(alice,{...device,timezone:await awake()});
  const request=(from:string)=>repo.queueSocial({userId:alice,fromUserId:from,category:'friend',sourceKey:`request:${from}`,copy,route:'/(tabs)/social',expiresAt:hour()});
  expect(await request(bob)).toBe(false);
  await repo.updatePreferences(alice,{friendRequestsEnabled:true});
  expect(await request(bob)).toBe(true);expect(await request(bob)).toBe(false);
  const job=await repo.claim();expect(await repo.payload(job!)).toBeNull();
  await sql`INSERT INTO friend_requests VALUES(gen_random_uuid(),${bob},${alice},'pending')`;
  expect(await repo.payload(job!)).toMatchObject({category:'friend',kind:'request',route:'/(tabs)/social'});
  const sent=await Promise.all(Array.from({length:4},()=>request(randomUUID())));expect(sent.every(Boolean)).toBe(true);
  expect(await request(randomUUID())).toBe(false);
});
it('finds who to tell when a request is accepted',async()=>{
  await sql`UPDATE users SET nickname='Bruno' WHERE id=${bob}`;const id=randomUUID();
  await sql`INSERT INTO friend_requests VALUES(${id},${alice},${bob},'pending')`;expect(await repo.acceptedRequest(id)).toBeNull();
  await sql`UPDATE friend_requests SET status='accepted'`;expect(await repo.acceptedRequest(id)).toEqual({sender:alice,friend:bob,name:'Bruno'});
  await repo.register(alice,{...device,timezone:await awake()});await repo.updatePreferences(alice,{friendRequestsEnabled:true});
  await repo.queueSocial({userId:alice,fromUserId:bob,category:'friend',sourceKey:`accepted:${bob}`,copy,route:'/(tabs)/social',expiresAt:hour()});
  const job=await repo.claim();expect(await repo.payload(job!)).toBeNull();
  await sql`INSERT INTO friendships VALUES(${alice},${bob})`;expect(await repo.payload(job!)).toMatchObject({category:'friend',kind:'accepted'});
  await sql`TRUNCATE friendships`;expect(await repo.payload(job!)).toBeNull();
});
it('counts simultaneous friend requests one after another',async()=>{
  await repo.register(alice,{...device,timezone:await awake()});await repo.updatePreferences(alice,{friendRequestsEnabled:true});
  const sent=await Promise.all(Array.from({length:9},()=>{const from=randomUUID();
    return repo.queueSocial({userId:alice,fromUserId:from,category:'friend',sourceKey:`request:${from}`,copy,route:'/(tabs)/social',expiresAt:hour()});}));
  expect(sent.filter(Boolean)).toHaveLength(5);
});
it('sends a game invite only by day, while it is open, and at most three an hour from one friend',async()=>{
  const zone=await awake();await repo.register(alice,{...device,timezone:zone});await repo.updatePreferences(alice,{matchInvitesEnabled:true,timezone:zone});
  const lobby=randomUUID();await sql`INSERT INTO lobbies VALUES(${lobby},${bob},'waiting')`;
  const invite=async()=>{const id=randomUUID();await sql`INSERT INTO lobby_challenge_invitations VALUES(${id},${bob},${alice},'pending',${lobby})`;
    return repo.queueSocial({userId:alice,fromUserId:bob,category:'invite',sourceKey:`${bob}:${id}`,copy,route:'/(tabs)',expiresAt:hour()});};
  expect(await invite()).toBe(true);
  const job=await repo.claim();expect(await repo.payload(job!)).toMatchObject({category:'invite',kind:'invite'});
  await sql`UPDATE lobbies SET host_user_id=${alice}`;expect(await repo.payload(job!)).toBeNull();
  await sql`UPDATE lobbies SET host_user_id=${bob},status='active'`;expect(await repo.payload(job!)).toBeNull();
  await sql`UPDATE lobbies SET status='waiting'`;expect(await repo.payload(job!)).not.toBeNull();
  await sql`UPDATE lobby_challenge_invitations SET status='canceled'`;expect(await repo.payload(job!)).toBeNull();
  expect(await invite()).toBe(true);expect(await invite()).toBe(true);expect(await invite()).toBe(false);
  // The invitations go with their room; the friend who opens room after room still gets three.
  await sql`DELETE FROM lobby_challenge_invitations`;expect(await invite()).toBe(false);
  const [night]=await sql`SELECT name FROM pg_timezone_names WHERE extract(hour FROM now() AT TIME ZONE name)=3 LIMIT 1`;
  await sql`TRUNCATE mobile_push_events CASCADE`;await repo.updatePreferences(alice,{timezone:night.name});expect(await invite()).toBe(false);
});

const showDay='2026-12-28',beforeShow=new Date('2026-12-28T17:46:00Z');
const wantsShow=async(user:string,phone=tbilisi)=>{await repo.register(user,phone);await repo.updatePreferences(user,{showRemindersEnabled:true});};
const putShow=(status='entry_open',started:Date|null=null)=>sql`INSERT INTO wl_tournaments(config,status,qualifier_starts_at)
  VALUES(${sql.json({event_slug:'orshabatoba',event_date:showDay})},${status},${started})`;
it('tells who asked for it about the show once, in the quarter of an hour before it',async()=>{
  await wantsShow(alice);await repo.register(bob,{...tbilisi,expoPushToken:'ExpoPushToken[bobtoken0123456789]'});await putShow();
  await repo.queueShow(undefined,new Date('2026-12-28T17:44:00Z'));
  await repo.queueShow(undefined,new Date('2026-12-28T18:00:00Z'));
  await repo.queueShow([bob],beforeShow);
  expect(await sql`SELECT 1 FROM mobile_push_events`).toHaveLength(0);
  await repo.queueShow(undefined,beforeShow);await repo.queueShow(undefined,new Date('2026-12-28T17:50:00Z'));
  expect(await sql`SELECT user_id,category,route,expires_at FROM mobile_push_events`).toEqual([
    {user_id:alice,category:'show',route:'/(game)/orshabatoba',expires_at:new Date('2026-12-28T18:00:00Z')}]);
});
it('says nothing about a show that is off or already on',async()=>{
  await wantsShow(alice);
  await repo.queueShow(undefined,beforeShow);
  await putShow('cancelled');await putShow('entry_open',beforeShow);
  await repo.queueShow(undefined,beforeShow);
  expect(await sql`SELECT 1 FROM mobile_push_events`).toHaveLength(0);
});
it('drops the show message when the host started meanwhile',async()=>{
  await wantsShow(alice);await putShow();await repo.queueShow(undefined,beforeShow);
  await sql`UPDATE mobile_push_events SET expires_at=now()+interval '10 minutes'`;
  const job=(await repo.claim())!;
  expect(await repo.payload(job)).toMatchObject({category:'show',kind:'show'});
  await sql`UPDATE wl_tournaments SET qualifier_starts_at=now()`;
  expect(await repo.payload(job)).toBeNull();
});

const carol='33333333-3333-4333-8333-333333333333',match='44444444-4444-4444-8444-444444444444';
/** Bob (1000 to 1030) finished a rated match; Alice is his friend with `rp` in the same game. */
const climb=async(rp:number,over:{kind?:string;placement?:number|null;placed?:number;game?:string}={})=>{
  await sql`UPDATE users SET nickname='Bruno' WHERE id=${bob}`;
  await sql`INSERT INTO seasons VALUES(3,'open')`;
  await sql`INSERT INTO friendships VALUES(${alice},${bob})`;
  await sql`INSERT INTO game_ratings VALUES(${alice},${over.game??'football_grid'},3,${rp},${over.placed??3}),(${bob},'football_grid',3,1030,3)`;
  await sql`INSERT INTO rating_changes VALUES('grid',${match},${bob},${over.kind??'user'},'football_grid',3,1000,1030,${over.placement??null})`;
  await repo.register(alice,device);await repo.updatePreferences(alice,{friendPassedEnabled:true});
};
it('finds the friends a match took its player past',async()=>{
  await climb(1010);
  expect(await repo.friendsPassed('grid',match)).toEqual([{userId:alice,passerId:bob,name:'Bruno',game:'football_grid'}]);
  await repo.updatePreferences(alice,{friendPassedEnabled:false});
  expect(await repo.friendsPassed('grid',match)).toEqual([]);
});
it.each([
  ['was already behind',990,{}],['was level before',1000,{}],['is still ahead',1031,{}],['is level now',1030,{}],
  ['plays another game',1010,{game:'auction'}],['has no rank yet',1010,{placed:2}],
  ['is passed by a placement',1010,{placement:3}],['is passed by a computer player',1010,{kind:'bot'}],
])('says nothing to a friend who %s',async(_,rp,over)=>{
  await climb(rp,over);
  expect(await repo.friendsPassed('grid',match)).toEqual([]);
});
it('says nothing to a friend who sat in the same match',async()=>{
  await climb(1010);
  await sql`INSERT INTO rating_changes VALUES('grid',${match},${alice},'user','football_grid',3,1040,1010,NULL)`;
  expect(await repo.friendsPassed('grid',match)).toEqual([]);
});
it('sends one such message a day, and only while the friend is still ahead and still a friend',async()=>{
  await climb(1010);
  const passed=(from:string)=>repo.queueSocial({userId:alice,fromUserId:from,category:'passed',sourceKey:`${from}:football_grid`,
    copy:friendPassedCopy('Bruno',friendRequestCopy('x').title),route:'/(tabs)/leaderboard',expiresAt:new Date(Date.now()+86_400_000)});
  expect(await passed(bob)).toBe(true);expect(await passed(bob)).toBe(false);expect(await passed(carol)).toBe(false);
  // Two around midnight would both arrive in the morning.
  await sql`UPDATE mobile_push_events SET local_day=local_day-1`;expect(await passed(carol)).toBe(false);
  const job=(await repo.claim())!;
  expect(await repo.payload(job)).toMatchObject({category:'passed',kind:'passed',route:'/(tabs)/leaderboard',timezone:'Europe/Istanbul'});
  await sql`UPDATE game_ratings SET rp=1030 WHERE subject_id=${alice}`;
  expect(await repo.payload(job)).toBeNull();
  await sql`UPDATE game_ratings SET rp=1010 WHERE subject_id=${alice}`;
  await sql`UPDATE seasons SET status='closed'`;
  expect(await repo.payload(job)).toBeNull();
  await sql`UPDATE seasons SET status='open'`;
  await sql`DELETE FROM friendships`;
  expect(await repo.payload(job)).toBeNull();
});
