-- RECORD ONLY: already applied on the live server on 22 Dec 2026 through the REST API
-- (https://api.hagerstone.com, service role). Kept so the change is in git. Safe to run again: it adds
-- only what is missing.
--
-- Three projects were created straight in CPS (cps.cps_projects), not through the Hub's
-- "Add site everywhere" (public.admin_add_site), so they were missing from the shared project list
-- (public.projects) that Finance, the Hub dashboards, Snags and BOQ Studio read:
--   BGRE T2 Gym Amenities Design and Build   BGRE-T2-GYM-AMENITIES   Bluegrass Business Park, Pune   (19 Dec)
--   Velocity Fintrust - Jaipur               VELOCITY-JPR                                            (21 Dec)
--   Vinfast Sector 90                        VINFAST-S90                                             (21 Dec)
--
-- What was added:
--   1. public.projects        one row each, is_cps + is_finance, cps_project_id = the existing CPS project.
--                             With cps_project_id filled in, the public -> CPS sync made no second CPS project
--                             (checked: cps.cps_projects stayed at 45 rows).
--   2. finance.food_rates     Rs 300/day for each name.
--   3. public.project_aliases "Pune - Bluegrass Business Park" -> the BGRE project. That name was set up by hand
--                             on 10 Dec (attendance geofence, food rate, 2 finance.employees); same site.
--   4. hr.sites               that existing Pune geofence got project_code = BGRE-T2-GYM-AMENITIES.
--
--   5. hr.sites               new geofences for the other two, located from the address (OpenStreetMap), so
--                             APPROXIMATE, not a pin at the gate:
--                               Velocity Fintrust - Jaipur  26.9007434, 75.7538983  500 m  (centre of Vidyut Nagar B, on Queens Road)
--                               Vinfast Sector 90           28.5135915, 77.4122605  700 m  (centre of Sector 90, Noida; covers the whole sector)
--                             Replace with the real pin when someone is at the site (update latitude/longitude/radius_meters,
--                             geocode_confidence = 'exact'). Do NOT use Hub "Add new site" for them: it would create a second project.

insert into public.projects (code, name, category, is_active, is_cps, is_finance, site_address, cps_project_id)
select c.code, c.name, 'project', true, true, true, c.site_address, c.id
from cps.cps_projects c
where c.code in ('BGRE-T2-GYM-AMENITIES', 'VELOCITY-JPR', 'VINFAST-S90')
  and not exists (
    select 1 from public.projects p
    where p.cps_project_id = c.id or p.code = c.code or lower(p.name) = lower(c.name)
  );

insert into finance.food_rates (site, rate)
select s.site, 300
from (values
  ('BGRE T2 Gym Amenities Design and Build'),
  ('Velocity Fintrust - Jaipur'),
  ('Vinfast Sector 90')
) as s(site)
where not exists (select 1 from finance.food_rates r where r.site = s.site);

insert into public.project_aliases (project_id, alias, source)
select p.id, 'Pune - Bluegrass Business Park', 'finance_site'
from public.projects p
where p.code = 'BGRE-T2-GYM-AMENITIES'
  and not exists (
    select 1 from public.project_aliases a where lower(a.alias) = lower('Pune - Bluegrass Business Park')
  );

update hr.sites
set project_code = 'BGRE-T2-GYM-AMENITIES'
where id = 'e1626feb-3913-4fe5-8663-4ba0e6ce3f68'
  and project_code is null;

-- 23 Dec 2026: renamed so the attendance site picker (HireFlow, hr.sites ordered by name) lists it under "BGRE".
-- Past punches keep their own site_name; home_site_id links by id. New name also added as a Finance alias.
update hr.sites
set name = 'BGRE Pune - Bluegrass Business Park'
where id = 'e1626feb-3913-4fe5-8663-4ba0e6ce3f68'
  and name = 'Pune - Bluegrass Business Park';

insert into public.project_aliases (project_id, alias, source)
select p.id, 'BGRE Pune - Bluegrass Business Park', 'manual'
from public.projects p
where p.code = 'BGRE-T2-GYM-AMENITIES'
  and not exists (
    select 1 from public.project_aliases a where lower(a.alias) = lower('BGRE Pune - Bluegrass Business Park')
  );

insert into hr.sites (name, code, project_code, latitude, longitude, radius_meters, active, address, source,
                      geocoded_at, geocode_confidence, geocode_provider)
select c.name, c.code, c.code, g.lat, g.lng, g.radius, true, c.site_address, 'cps', now(), 'approx', 'nominatim'
from (values
  ('VELOCITY-JPR', 26.9007434::double precision, 75.7538983::double precision, 500),
  ('VINFAST-S90',  28.5135915::double precision, 77.4122605::double precision, 700)
) as g(code, lat, lng, radius)
join cps.cps_projects c on c.code = g.code
where not exists (
  select 1 from hr.sites s
  where s.code = c.code or s.project_code = c.code or lower(s.name) = lower(c.name)
);
