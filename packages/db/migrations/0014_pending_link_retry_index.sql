CREATE INDEX `links_pending_retry_idx` ON `links` (`reconcile_attempts`,`last_reconcile_at`) WHERE +lifecycle_state IN ('pending_publish', 'pending_delete');
