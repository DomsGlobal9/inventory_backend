-- The shop's shipping wallet (PLAN-logistics.md 14): shipping:wallet_view (the balance and every line) and
-- shipping:wallet_recharge (add money, question a charge). Every shop's ADMIN gets both, as a new shop's does; packers do
-- not: packing shows them a price, never the wallet. Only ever adds; a shop's own roles are not touched; SUPER_ADMIN
-- holds the wildcard. Safe to run again.

INSERT INTO "permissions" ("id", "key", "description") VALUES
  (gen_random_uuid()::text, 'shipping:wallet_view', 'See the shipping wallet: its balance, payments and charges'),
  (gen_random_uuid()::text, 'shipping:wallet_recharge', 'Add money to the shipping wallet, and question a charge')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN ('shipping:wallet_view', 'shipping:wallet_recharge')
WHERE r."name" = 'ADMIN'
ON CONFLICT DO NOTHING;
