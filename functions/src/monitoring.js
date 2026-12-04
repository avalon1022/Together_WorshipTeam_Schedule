/**
 * 서버 사용량 (Google Cloud Monitoring)
 * - 앱 서버 계정에 '모니터링 뷰어' 역할이 있어야 읽을 수 있어요.
 * - 읽기 자체는 무료이고, 앱 데이터(Firestore)는 건드리지 않아요.
 */
'use strict';

const BASE = 'https://monitoring.googleapis.com/v3/projects/';

// metricType의 [start, end] 합계. groupBy를 주면 { 그룹 값: 합계 }, 없으면 { '': 합계 }
function makeMonitoringClient({ projectId, getToken, fetch }) {
  async function sum(metricType, start, end, groupBy) {
    const secs = Math.max(60, Math.ceil((end - start) / 1000));
    const out = {};
    let pageToken = '';
    do {
      const p = new URLSearchParams({
        filter: `metric.type="${metricType}"`,
        'interval.startTime': new Date(start).toISOString(),
        'interval.endTime': new Date(end).toISOString(),
        'aggregation.alignmentPeriod': secs + 's',
        'aggregation.perSeriesAligner': 'ALIGN_SUM',
        'aggregation.crossSeriesReducer': 'REDUCE_SUM',
      });
      if (groupBy) p.append('aggregation.groupByFields', groupBy);
      if (pageToken) p.set('pageToken', pageToken);
      const token = await getToken();
      const res = await fetch(BASE + encodeURIComponent(projectId) + '/timeSeries?' + p.toString(), { headers: { Authorization: 'Bearer ' + token } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const e = new Error((body.error && body.error.message) || ('모니터링 응답 오류 ' + res.status));
        e.status = res.status;
        throw e;
      }
      (body.timeSeries || []).forEach(ts => {
        const key = groupBy ? (((ts.resource || {}).labels || {})[groupBy.split('.').pop()] || '') : '';
        const v = (ts.points || []).reduce((a, pt) => a + Number((pt.value || {}).int64Value || (pt.value || {}).doubleValue || 0), 0);
        out[key] = (out[key] || 0) + v;
      });
      pageToken = body.nextPageToken || '';
    } while (pageToken);
    return out;
  }
  return { projectId, sum };
}

module.exports = { makeMonitoringClient };
