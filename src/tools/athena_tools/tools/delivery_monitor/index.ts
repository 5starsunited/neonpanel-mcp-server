import type { ToolRegistry } from '../../../types';
import { registerDeliveryMonitorGetAsinHistoryTool } from './get_asin_history/register';
import { registerDeliveryMonitorGetDailyDigestTool } from './get_daily_digest/register';
import { registerDeliveryMonitorGetRunStatusTool } from './get_run_status/register';
import { registerDeliveryMonitorListRegionsTool } from './list_regions/register';
import { registerDeliveryMonitorListRygThresholdsTool } from './list_ryg_thresholds/register';
import { registerDeliveryMonitorListSignalsTool } from './list_signals/register';
import { registerDeliveryMonitorListTrackedAsinsTool } from './list_tracked_asins/register';
import { registerDeliveryMonitorRunCheckTool } from './run_check/register';
import { registerDeliveryMonitorWriteRegionsTool } from './write_regions/register';
import { registerDeliveryMonitorWriteRygThresholdsTool } from './write_ryg_thresholds/register';
import { registerDeliveryMonitorWriteTrackedAsinsTool } from './write_tracked_asins/register';

/** Amazon Delivery Monitor, every Amazon marketplace (Iceberg tables in athena_ddl/delivery_monitor_state/, via Athena). */
export function registerDeliveryMonitorTools(registry: ToolRegistry) {
  registerDeliveryMonitorListSignalsTool(registry);
  registerDeliveryMonitorGetDailyDigestTool(registry);
  registerDeliveryMonitorGetAsinHistoryTool(registry);
  registerDeliveryMonitorListTrackedAsinsTool(registry);
  registerDeliveryMonitorWriteTrackedAsinsTool(registry);
  registerDeliveryMonitorListRegionsTool(registry);
  registerDeliveryMonitorWriteRegionsTool(registry);
  registerDeliveryMonitorListRygThresholdsTool(registry);
  registerDeliveryMonitorWriteRygThresholdsTool(registry);
  registerDeliveryMonitorGetRunStatusTool(registry);
  registerDeliveryMonitorRunCheckTool(registry);
}
