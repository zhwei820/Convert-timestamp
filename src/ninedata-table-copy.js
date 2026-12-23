/**
 * NineData 查询结果表右键复制
 *
 * 右键单元格：复制该格；Shift+右键单元格 / 右键行号：复制整行；
 * 右键列头：复制列名；右键左上角「NO.」：复制整张表（含表头）；Alt+右键：放行原菜单。
 *
 * 结果表是 react-virtualized MultiGrid，横纵都只渲染可视区附近的格子，
 * 整行 / 整表靠滚动主网格逐屏收集；收不齐时报错，不复制残缺数据。
 */
(function () {
  if (window.__ndTableCopyInstalled) return;
  window.__ndTableCopyInstalled = true;

  const CELL = '[data-testid="sql-window-result-cell"]';
  const LEFT = '.BottomLeftGrid_ScrollWrapper';
  const RENDER_TIMEOUT_MS = 3000;

  function cellText(cell) {
    const clone = cell.cloneNode(true);
    clone.querySelectorAll('.cell-value-tooltip').forEach((el) => el.remove());
    return clone.textContent;
  }

  // 只给会破坏行列结构的值加引号，JSON 等含普通引号的值保持原样
  const tsvField = (v) => (/[\t\r\n]|^"/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) throw new Error('写入剪贴板失败');
    }
  }

  let toastEl, toastTimer;
  function toast(msg, sticky) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.style.cssText =
        'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
        'background:#303d46;color:#fff;padding:6px 12px;border-radius:6px;font-size:12px;' +
        'max-width:60vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(() => (toastEl.style.display = 'none'), 2000);
  }

  function findTable(el) {
    for (let n = el; n; n = n.parentElement) {
      const left = n.querySelector(LEFT);
      if (left) {
        const body = left.parentElement;
        const right = body.querySelector(':scope > .ReactVirtualized__Grid');
        // 唯一的列被冻结时右侧网格是空的，改滚左侧
        const main = right && right.querySelector(CELL) ? right : left.querySelector('.ReactVirtualized__Grid');
        return { root: n, body, main };
      }
    }
    return null;
  }

  function renderedCells(container) {
    return [...container.querySelectorAll('.J_Cell')].map((outer) => {
      const s = outer.style;
      const el = outer.querySelector(CELL); // 行号格没有
      const left = parseFloat(s.left);
      const top = parseFloat(s.top);
      return {
        el, left, top,
        right: left + parseFloat(s.width),
        bottom: top + parseFloat(s.height),
        row: el && Number(el.dataset.rowIndex),
        name: el && el.dataset.columnName,
        frozen: !!outer.closest(LEFT),
      };
    });
  }

  // 等可视区左上角、右下角都有格子，才算这一屏渲染完
  async function waitRendered(main) {
    const deadline = Date.now() + RENDER_TIMEOUT_MS;
    for (;;) {
      await new Promise(requestAnimationFrame);
      const inner = main.firstElementChild;
      const cells = renderedCells(main);
      const x1 = main.scrollLeft + 1;
      const y1 = main.scrollTop + 1;
      const x2 = Math.min(main.scrollLeft + main.clientWidth, inner ? inner.offsetWidth : 0) - 1;
      const y2 = Math.min(main.scrollTop + main.clientHeight, inner ? inner.offsetHeight : 0) - 1;
      const covers = (x, y) =>
        cells.some((c) => c.left <= x && x <= c.right && c.top <= y && y <= c.bottom);
      if (covers(x1, y1) && covers(x2, y2)) return cells;
      if (!main.isConnected || Date.now() > deadline) throw new Error('表格渲染超时');
    }
  }

  async function collect({ body, main }, onlyRow) {
    const columns = new Map(); // 用位置而非列名做 key：联表查询会有同名列
    const rows = new Map();
    const add = (c) => {
      if (!c.el) return;
      if (onlyRow !== undefined && c.row !== onlyRow) return;
      const key = (c.frozen ? 'L' : 'R') + c.left;
      columns.set(key, c);
      if (!rows.has(c.row)) rows.set(c.row, new Map());
      const row = rows.get(c.row);
      if (!row.has(key)) row.set(key, cellText(c.el));
    };

    const origin = { left: main.scrollLeft, top: main.scrollTop };
    try {
      let x = 0;
      for (;;) {
        let y = onlyRow === undefined ? 0 : origin.top;
        let nextX = Infinity; // 横向预渲染范围每屏不同，取最小值才不会跳过列
        for (;;) {
          main.scrollLeft = x;
          main.scrollTop = y;
          const cells = await waitRendered(main);
          renderedCells(body).forEach(add);
          nextX = Math.min(nextX, Math.max(...cells.map((c) => c.right)));
          const nextY = Math.max(...cells.map((c) => c.bottom));
          if (onlyRow !== undefined || nextY >= main.firstElementChild.offsetHeight - 1) break;
          if (nextY <= y) throw new Error('表格滚动异常');
          y = nextY;
          toast(`正在收集… 已读 ${rows.size} 行`, true);
        }
        if (nextX >= main.firstElementChild.offsetWidth - 1) break;
        if (nextX <= x) throw new Error('表格滚动异常');
        x = nextX;
      }
    } finally {
      main.scrollLeft = origin.left;
      main.scrollTop = origin.top;
    }

    const cols = [...columns].sort(([, a], [, b]) => b.frozen - a.frozen || a.left - b.left);
    const rowIds = [...rows.keys()].sort((a, b) => a - b);
    const complete =
      rowIds.length > 0 &&
      rowIds[rowIds.length - 1] - rowIds[0] + 1 === rowIds.length &&
      rowIds.every((id) => cols.every(([key]) => rows.get(id).has(key)));
    if (!complete) throw new Error('有单元格未读到');

    return {
      header: cols.map(([, c]) => c.name),
      rows: rowIds.map((id) => cols.map(([key]) => rows.get(id).get(key))),
    };
  }

  const toLine = (values) => values.map(tsvField).join('\t');

  async function copyText(text) {
    await copy(text);
    toast('已复制：' + (text || '(空)'));
  }

  async function copyRow(table, row) {
    const data = await collect(table, row);
    await copy(toLine(data.rows[0]));
    toast(`已复制第 ${row} 行，${data.header.length} 列`);
  }

  async function copyAll(table) {
    if (!table.body.querySelector(CELL)) throw new Error('没有数据');
    const data = await collect(table);
    await copy([data.header, ...data.rows].map(toLine).join('\n'));
    toast(`已复制整表：${data.rows.length} 行 × ${data.header.length} 列`);
  }

  function resolveAction(target, shiftKey) {
    const table = findTable(target);
    if (!table || !table.main) return null;

    const header = target.closest('.resizable-header-cell');
    if (header && table.root.contains(header)) {
      const name = header.querySelector('.user-select-none > span');
      return name ? () => copyText(name.textContent) : () => copyAll(table);
    }

    const cell = target.closest('.J_Cell');
    if (!cell || !table.body.contains(cell)) return null;
    if (cell.classList.contains('J_Identify')) {
      const top = parseFloat(cell.style.top);
      const peer = renderedCells(table.body).find((c) => c.el && c.top === top);
      return peer ? () => copyRow(table, peer.row) : null;
    }
    const value = cell.querySelector(CELL);
    if (!value) return null;
    return shiftKey
      ? () => copyRow(table, Number(value.dataset.rowIndex))
      : () => copyText(cellText(value));
  }

  let busy = false;
  window.addEventListener('contextmenu', (e) => {
    if (e.altKey || !(e.target instanceof Element)) return;
    const action = resolveAction(e.target, e.shiftKey);
    if (!action) return;

    e.preventDefault();
    e.stopImmediatePropagation();
    if (busy) return;
    busy = true;
    action()
      .catch((err) => toast('复制失败：' + err.message))
      .finally(() => (busy = false));
  }, true);
})();
