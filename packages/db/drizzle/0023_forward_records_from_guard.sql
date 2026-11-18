-- forward_records_from is kept once any strategy version is registered (C107; `setSetting`
-- refuses it with a reason): registration, `recordsDay` and the audit read its current value, so
-- an update or delete (a hand edit, or a delete then a new first setting) would move where the
-- stored forward records start. Setting the same value again changes nothing and is allowed; the
-- first setting (no row yet) is an insert and is allowed.
CREATE TRIGGER `app_settings_forward_records_from_no_update` BEFORE UPDATE ON `app_settings`
WHEN OLD.key = 'forward_records_from'
  AND (NEW.key IS NOT OLD.key OR NEW.value IS NOT OLD.value)
  AND EXISTS (SELECT 1 FROM `strategy_versions`)
BEGIN
  SELECT RAISE(ABORT, 'forward_records_from is kept once a strategy version is registered: forward records start from it');
END;
--> statement-breakpoint
CREATE TRIGGER `app_settings_forward_records_from_no_delete` BEFORE DELETE ON `app_settings`
WHEN OLD.key = 'forward_records_from' AND EXISTS (SELECT 1 FROM `strategy_versions`)
BEGIN
  SELECT RAISE(ABORT, 'forward_records_from is kept once a strategy version is registered: forward records start from it');
END;
--> statement-breakpoint
-- REPLACE guard (as 0019): INSERT OR REPLACE on the existing key would delete the old row without
-- firing the no-delete trigger.
CREATE TRIGGER `app_settings_forward_records_from_no_replace` BEFORE INSERT ON `app_settings`
WHEN NEW.key = 'forward_records_from'
  AND EXISTS (SELECT 1 FROM `app_settings` WHERE `key` = NEW.key AND `value` IS NOT NEW.value)
  AND EXISTS (SELECT 1 FROM `strategy_versions`)
BEGIN
  SELECT RAISE(ABORT, 'forward_records_from is kept once a strategy version is registered: forward records start from it');
END;
