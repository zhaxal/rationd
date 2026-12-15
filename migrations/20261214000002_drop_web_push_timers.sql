-- Drop Web Push subscription and rest-timer schedule tables after removing server push alerts.

drop table if exists public.rest_timer_schedule;
drop table if exists public.push_subscription;
