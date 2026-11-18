CREATE TABLE `symbol_revisions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`symbol_id` integer NOT NULL,
	`field` text NOT NULL,
	`old_value` text,
	`new_value` text,
	`reason` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`symbol_id`) REFERENCES `symbols`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "symbol_revisions_field_check" CHECK("symbol_revisions"."field" IN ('tier', 'assetClass', 'currency', 'leverageFactor', 'underlying', 'issuer', 'indexSeries', 'domicile'))
);
--> statement-breakpoint
CREATE INDEX `symbol_revisions_symbol_idx` ON `symbol_revisions` (`symbol_id`);--> statement-breakpoint
-- The symbol revision log (C38): each row gives a reason and changes something.
CREATE TRIGGER `symbol_revisions_checked` BEFORE INSERT ON `symbol_revisions`
WHEN trim(NEW.reason) = '' OR NEW.old_value IS NEW.new_value
BEGIN
  SELECT RAISE(ABORT, 'a symbol revision changes a value and gives a reason');
END;
--> statement-breakpoint
-- REPLACE guard (as 0019): INSERT OR REPLACE on an existing id would delete the old row without
-- firing the no-delete trigger.
CREATE TRIGGER `symbol_revisions_no_replace` BEFORE INSERT ON `symbol_revisions`
WHEN EXISTS (SELECT 1 FROM `symbol_revisions` WHERE `id` = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'symbol_revisions: a row with this key exists and is kept');
END;
--> statement-breakpoint
CREATE TRIGGER `symbol_revisions_no_update` BEFORE UPDATE ON `symbol_revisions`
BEGIN
  SELECT RAISE(ABORT, 'symbol_revisions is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER `symbol_revisions_no_delete` BEFORE DELETE ON `symbol_revisions`
BEGIN
  SELECT RAISE(ABORT, 'symbol_revisions is append-only');
END;
