-- 0003_family_group.sql: Family group member colors and historical record ownership

ALTER TABLE users ADD COLUMN color TEXT NOT NULL DEFAULT '';

-- 将单用户时代遗留的 usr_default 记录归属给默认家庭组中的首位用户（幂等）
UPDATE records
SET uid = (SELECT id FROM users WHERE space_id = 'default' ORDER BY created_at ASC LIMIT 1)
WHERE space_id = 'default'
  AND (uid = 'usr_default' OR uid = '' OR uid IS NULL)
  AND EXISTS (SELECT 1 FROM users WHERE space_id = 'default');
