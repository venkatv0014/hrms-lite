// HRMS Lite — small progressive enhancements. No libraries, no network calls.
// Every page still works without this file; it only makes common tasks faster.
(function () {
  'use strict';

  // Sub-entry kinds, for the colour of a day.
  var KINDS = { half_day: 'half', ot_half: 'ot-half', ot_full: 'ot-full' };
  var MAIN_LABEL = { present: 'Present', leave: 'Leave', holiday: 'Paid holiday', weekly_off: 'Weekly off' };
  var SUB_LABEL = { half_day: 'half-day leave', ot_half: 'overtime ½', ot_full: 'overtime full' };
  // Which sub-entries a main entry accepts (the server enforces the same rules).
  var SUBS_ALLOWED = {
    '': [],
    present: ['half_day', 'ot_half', 'ot_full'],
    leave: [],
    holiday: ['ot_half', 'ot_full'],
    weekly_off: ['ot_half', 'ot_full'],
  };
  function defaultMain(isOff) { return isOff ? 'weekly_off' : 'present'; }
  function compose(main, sub) {
    if (main === '' || sub === '') return main;
    return main === 'present' ? sub : main + '+' + sub;
  }

  function all(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  /* ---- unsaved-changes guard (attendance forms) ---- */
  var dirty = false;
  function markDirty() {
    dirty = true;
    all('[data-dirty-note]').forEach(function (node) { node.hidden = false; });
  }
  window.addEventListener('beforeunload', function (event) {
    if (!dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });
  all('form[data-guard]').forEach(function (form) {
    form.addEventListener('submit', function () { dirty = false; });
    form.addEventListener('change', markDirty);
  });

  /* ---- PF (and any other) switch that reveals a group of fields ---- */
  all('input[data-toggle-fields]').forEach(function (toggle) {
    var target = document.querySelector(toggle.getAttribute('data-toggle-fields'));
    if (!target) return;
    function sync() {
      target.hidden = !toggle.checked;
      all('input, select, textarea', target).forEach(function (field) {
        field.disabled = !toggle.checked;
      });
    }
    toggle.addEventListener('change', sync);
    sync();
  });

  /* ---- employee calendar editor: main entry + sub-entry per day, brushes, shortcuts ---- */
  var editor = document.querySelector('[data-calendar-editor]');
  if (editor) {
    var brush = null; // { type: 'main' | 'sub' | 'clear', value: '' }
    var days = all('[data-day]', editor);
    var brushButtons = all('[data-brush-main], [data-brush-sub], [data-brush-clear]', editor);
    var noteNode = editor.querySelector('[data-brush-note]');

    function mainSel(day) { return day.querySelector('[data-main-select]'); }
    function subSel(day) { return day.querySelector('[data-sub-select]'); }
    function isOff(day) { return day.getAttribute('data-weekly-off') === '1'; }
    function hasOption(select, value) {
      return Array.prototype.some.call(select.options, function (option) { return option.value === value; });
    }
    function note(text) { if (noteNode) noteNode.textContent = text; }

    function gate(day) {
      var allowed = SUBS_ALLOWED[mainSel(day).value] || [];
      Array.prototype.forEach.call(subSel(day).options, function (option) {
        option.disabled = option.value !== '' && allowed.indexOf(option.value) === -1;
      });
      if (subSel(day).value !== '' && allowed.indexOf(subSel(day).value) === -1) subSel(day).value = '';
    }

    function paint(day) {
      var main = mainSel(day).value;
      var sub = subSel(day).value;
      var state = day.querySelector('[data-state]');
      var kind;
      var label;
      if (main === '') { kind = isOff(day) ? 'weekly-off' : 'unmarked'; label = isOff(day) ? 'Weekly off' : 'Not marked'; }
      else if (main === 'leave') { kind = 'leave'; label = MAIN_LABEL.leave; }
      else if (main === 'holiday') { kind = 'holiday'; label = MAIN_LABEL.holiday + (sub ? ' + ' + SUB_LABEL[sub] : ''); }
      else if (main === 'weekly_off') { kind = 'weekly-off'; label = MAIN_LABEL.weekly_off + (sub ? ' + ' + SUB_LABEL[sub] : ''); }
      else { kind = sub ? KINDS[sub] : 'present'; label = MAIN_LABEL.present + (sub ? ' + ' + SUB_LABEL[sub] : ''); }
      state.className = 'cal-state kind-' + kind;
      state.textContent = label;
    }

    function refreshCounts() {
      var counts = { present: 0, leave: 0, half: 0, unmarked: 0 };
      days.forEach(function (day) {
        if (mainSel(day).disabled) return;
        var main = mainSel(day).value;
        var sub = subSel(day).value;
        if (main === 'leave') counts.leave += 1;
        else if (main === 'present' && sub === 'half_day') counts.half += 1;
        else if (main === 'present') counts.present += 1;
        else if (main === '' && !isOff(day)) counts.unmarked += 1;
      });
      Object.keys(counts).forEach(function (key) {
        var node = editor.querySelector('[data-count="' + key + '"]');
        if (node) node.textContent = String(counts[key]);
      });
    }

    function changed(day) { gate(day); paint(day); refreshCounts(); markDirty(); }

    function setMain(day, value) {
      if (mainSel(day).disabled) return;
      if (!hasOption(mainSel(day), value)) {
        note('That main entry is not allowed on a weekly off. Use W, and add OH or OF if the employee worked.');
        return;
      }
      mainSel(day).value = value;
      note('');
      changed(day);
    }

    function setSub(day, value) {
      if (mainSel(day).disabled) return;
      if (value !== '' && mainSel(day).value === '') {
        var fallback = defaultMain(isOff(day));
        if (!hasOption(mainSel(day), fallback)) return;
        mainSel(day).value = fallback; // a sub-entry always sits on a main entry
      }
      if (value !== '' && (SUBS_ALLOWED[mainSel(day).value] || []).indexOf(value) === -1) {
        note('That sub-entry does not fit this day\u2019s main entry (leave takes none; D and W take only OH or OF).');
        return;
      }
      if (value !== '' && !hasOption(subSel(day), value)) return;
      subSel(day).value = value;
      note('');
      changed(day);
    }

    function clearDay(day) {
      if (mainSel(day).disabled) return;
      mainSel(day).value = '';
      subSel(day).value = '';
      changed(day);
    }

    function applyBrush(day) {
      if (!brush) return;
      if (brush.type === 'main') setMain(day, brush.value);
      else if (brush.type === 'sub') setSub(day, brush.value);
      else clearDay(day);
    }

    function selectBrush(next) {
      var same = brush && next && brush.type === next.type && brush.value === next.value;
      brush = same ? null : next;
      brushButtons.forEach(function (button) {
        var mine =
          button.hasAttribute('data-brush-main') ? { type: 'main', value: button.getAttribute('data-brush-main') }
          : button.hasAttribute('data-brush-sub') ? { type: 'sub', value: button.getAttribute('data-brush-sub') }
          : { type: 'clear', value: '' };
        button.setAttribute('aria-pressed', String(Boolean(brush) && mine.type === brush.type && mine.value === brush.value));
      });
      editor.classList.toggle('is-painting', Boolean(brush));
    }

    days.forEach(function (day) {
      gate(day);
      paint(day);
      mainSel(day).addEventListener('change', function () { changed(day); });
      subSel(day).addEventListener('change', function () {
        if (subSel(day).value !== '' && mainSel(day).value === '') {
          var fallback = defaultMain(isOff(day));
          if (hasOption(mainSel(day), fallback)) mainSel(day).value = fallback;
        }
        changed(day);
      });
      day.addEventListener('click', function (event) {
        if (!brush || event.target.closest('select')) return;
        applyBrush(day);
      });
    });

    brushButtons.forEach(function (button) {
      button.addEventListener('click', function () {
        if (button.hasAttribute('data-brush-main')) selectBrush({ type: 'main', value: button.getAttribute('data-brush-main') });
        else if (button.hasAttribute('data-brush-sub')) selectBrush({ type: 'sub', value: button.getAttribute('data-brush-sub') });
        else selectBrush({ type: 'clear', value: '' });
      });
    });

    all('[data-fill-working]', editor).forEach(function (button) {
      button.addEventListener('click', function () {
        days.forEach(function (day) {
          if (isOff(day) || mainSel(day).value !== '') return;
          setMain(day, 'present');
        });
      });
    });

    all('[data-clear-all]', editor).forEach(function (button) {
      button.addEventListener('click', function () { days.forEach(clearDay); });
    });

    var KEYS = {
      p: { type: 'main', value: 'present' }, l: { type: 'main', value: 'leave' },
      d: { type: 'main', value: 'holiday' }, w: { type: 'main', value: 'weekly_off' },
      h: { type: 'sub', value: 'half_day' }, o: { type: 'sub', value: 'ot_half' },
      f: { type: 'sub', value: 'ot_full' }, r: { type: 'sub', value: '' }, c: { type: 'clear', value: '' },
    };
    document.addEventListener('keydown', function (event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName)) return;
      var key = event.key.toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(KEYS, key)) return;
      selectBrush(KEYS[key]);
    });
    refreshCounts();
  }

  /* ---- month overview: edit mode shows a main dropdown and a sub-entry dropdown in every cell ---- */
  var grid = document.querySelector('form[data-grid-editor]');
  if (grid) {
    var mainChoices = JSON.parse(grid.getAttribute('data-mains') || '[]');
    var subChoices = JSON.parse(grid.getAttribute('data-subs') || '[]');
    var cells = all('td[data-emp]', grid);
    var editing = false;
    var originals = new Map();
    var editBtn = grid.querySelector('[data-grid-edit]');
    var saveBtn = grid.querySelector('[data-grid-save]');
    var cancelBtn = grid.querySelector('[data-grid-cancel]');

    function fill(select, choices, keep) {
      choices.forEach(function (choice) {
        if (keep && !keep(choice[0])) return;
        var node = document.createElement('option');
        node.value = choice[0];
        node.textContent = choice[1];
        select.appendChild(node);
      });
    }

    function cellOption(cell) {
      var pair = cell.querySelector('.cell-pair');
      if (!pair) return cell.getAttribute('data-opt');
      var selects = pair.querySelectorAll('select');
      return compose(selects[0].value, selects[1].value);
    }

    function setEditing(on) {
      editing = on;
      editBtn.hidden = on;
      saveBtn.hidden = !on;
      cancelBtn.hidden = !on;
      cells.forEach(function (cell) {
        if (!on) {
          cell.innerHTML = originals.get(cell) || cell.innerHTML;
          cell.classList.remove('is-changed');
          return;
        }
        originals.set(cell, cell.innerHTML);
        var off = cell.getAttribute('data-off') === '1';
        var currentMain = cell.getAttribute('data-main');
        var main = document.createElement('select');
        var sub = document.createElement('select');
        main.setAttribute('aria-label', 'Main entry ' + cell.getAttribute('data-date'));
        sub.setAttribute('aria-label', 'Sub-entry ' + cell.getAttribute('data-date'));
        // On a weekly off only nothing / W are offered (P, L, D are refused by the server too).
        fill(main, mainChoices, function (value) {
          return !off || value === '' || value === 'weekly_off' || value === currentMain;
        });
        fill(sub, subChoices, function (value) { return !off || value !== 'half_day'; });
        main.value = currentMain;
        sub.value = cell.getAttribute('data-sub');

        function gateSub() {
          var allowed = SUBS_ALLOWED[main.value] || [];
          Array.prototype.forEach.call(sub.options, function (option) {
            option.disabled = option.value !== '' && allowed.indexOf(option.value) === -1;
          });
          if (sub.value !== '' && allowed.indexOf(sub.value) === -1) sub.value = '';
        }
        function refresh() {
          gateSub();
          cell.classList.toggle('is-changed', compose(main.value, sub.value) !== cell.getAttribute('data-opt'));
          markDirty();
        }
        main.addEventListener('change', refresh);
        sub.addEventListener('change', function () {
          if (sub.value !== '' && main.value === '') {
            var fallback = defaultMain(off);
            if (Array.prototype.some.call(main.options, function (option) { return option.value === fallback; })) main.value = fallback;
          }
          refresh();
        });

        var pair = document.createElement('div');
        pair.className = 'cell-pair';
        pair.appendChild(main);
        pair.appendChild(sub);
        cell.textContent = '';
        cell.appendChild(pair);
        gateSub();
      });
      if (!on) { dirty = false; all('[data-dirty-note]').forEach(function (n) { n.hidden = true; }); }
    }

    editBtn.addEventListener('click', function () { setEditing(true); });
    cancelBtn.addEventListener('click', function () { setEditing(false); });
    grid.addEventListener('submit', function (event) {
      if (!editing) { event.preventDefault(); return; }
      var count = 0;
      cells.forEach(function (cell) {
        var option = cellOption(cell);
        if (option === cell.getAttribute('data-opt')) return;
        var input = document.createElement('input');
        input.type = 'hidden';
        input.name = 'cell_' + cell.getAttribute('data-emp') + '_' + cell.getAttribute('data-date');
        input.value = option;
        grid.appendChild(input);
        count += 1;
      });
      if (count === 0) { event.preventDefault(); setEditing(false); return; }
      dirty = false;
    });
  }

  /* ---- day sheet: the sub-entry follows the main entry (leave takes none; D and W only OH / OF) ---- */
  all('tr[data-row]').forEach(function (row) {
    var mains = all('input[data-main]', row);
    var plus = all('input[data-plus]', row);
    var off = row.getAttribute('data-off') === '1';
    // Radios the server rendered disabled (for example P on a weekly off) must stay disabled.
    mains.concat(plus).forEach(function (radio) { radio.setAttribute('data-locked', radio.disabled ? '1' : '0'); });

    function checked(group) { return group.filter(function (radio) { return radio.checked; })[0]; }
    function gate() {
      var main = checked(mains) ? checked(mains).value : '';
      var allowed = SUBS_ALLOWED[main] || [];
      plus.forEach(function (radio) {
        var blocked = radio.value !== '' && allowed.indexOf(radio.value) === -1;
        radio.disabled = blocked || radio.getAttribute('data-locked') === '1';
      });
      var current = checked(plus);
      if (current && current.value !== '' && current.disabled) {
        plus.filter(function (radio) { return radio.value === ''; })[0].checked = true;
      }
    }
    mains.forEach(function (radio) { radio.addEventListener('change', gate); });
    plus.forEach(function (radio) {
      radio.addEventListener('change', function () {
        if (radio.value === '' || !radio.checked) return;
        var current = checked(mains);
        if (!current || current.value === '') {
          var want = defaultMain(off);
          var target = mains.filter(function (main) { return main.value === want && main.getAttribute('data-locked') !== '1'; })[0];
          if (target) target.checked = true;
        }
        gate();
      });
    });
    gate();
  });

  /* ---- row selection: select all / individual / several (payroll edit, day sheet marking) ---- */
  all('[data-select-table]').forEach(function (table) {
    var scope = table.closest('main') || document;
    var master = table.querySelector('[data-select-all]');
    function rows() {
      return all('[data-select-row]', table).filter(function (box) {
        var tr = box.closest('tr');
        return !(tr && tr.hidden); // a filtered-out row is never selected by "select all"
      });
    }
    function selected() { return rows().filter(function (box) { return box.checked; }); }
    function refresh() {
      var chosen = selected().length;
      var total = rows().length;
      if (master) {
        master.checked = total > 0 && chosen === total;
        master.indeterminate = chosen > 0 && chosen < total;
      }
      all('[data-selected-count]', scope).forEach(function (node) { node.textContent = String(chosen); });
      all('[data-needs-selection]', scope).forEach(function (button) { button.disabled = chosen === 0; });
    }
    if (master) {
      master.addEventListener('change', function () {
        rows().forEach(function (box) { box.checked = master.checked; });
        refresh();
      });
    }
    table.addEventListener('change', function (event) {
      if (event.target && event.target.hasAttribute('data-select-row')) refresh();
    });
    var filter = document.querySelector('input[data-filter]');
    if (filter) filter.addEventListener('input', refresh);
    refresh();

    /* bulk marking on the day sheet: apply a main entry or sub-entry to every ticked row */
    var note = scope.querySelector('[data-bulk-note]');
    function pick(row, selector, value) {
      return all(selector, row).filter(function (radio) { return radio.value === value; })[0];
    }
    function apply(kind, value) {
      var skipped = 0;
      selected().forEach(function (box) {
        var row = box.closest('tr');
        var radio = pick(row, kind === 'main' ? 'input[data-main]' : 'input[data-plus]', value);
        if (!radio || radio.disabled) { skipped += 1; return; }
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true })); // runs the same rules as a click
        if (kind === 'sub' && value !== '') {
          var main = row.querySelector('input[data-main]:checked');
          if (!main || main.value === '' ) skipped += 1;
        }
      });
      if (note) note.textContent = skipped ? skipped + ' row(s) skipped: not allowed for that entry on this day.' : '';
      markDirty();
    }
    all('[data-bulk-main]', scope).forEach(function (button) {
      button.addEventListener('click', function () { apply('main', button.getAttribute('data-bulk-main')); });
    });
    all('[data-bulk-sub]', scope).forEach(function (button) {
      button.addEventListener('click', function () { apply('sub', button.getAttribute('data-bulk-sub')); });
    });
  });

  /* ---- day sheet: mark everyone with one click ---- */
  all('[data-mark-all]').forEach(function (button) {
    button.addEventListener('click', function (event) {
      var value = button.getAttribute('data-mark-all');
      var radios = all('input[data-main][value="' + value + '"]');
      if (radios.length === 0) return;
      event.preventDefault();
      // Only rows that are still "not marked": existing entries are never overwritten by the shortcut.
      radios.forEach(function (radio) {
        var row = radio.closest('tr');
        var current = row && row.querySelector('input[data-main]:checked');
        if (!radio.disabled && (!current || current.value === '')) radio.checked = true;
      });
      markDirty();
    });
  });

  /* ---- live table filter ---- */
  all('input[data-filter]').forEach(function (input) {
    var table = document.querySelector(input.getAttribute('data-filter'));
    if (!table) return;
    var empty = document.querySelector('[data-filter-empty]');
    input.addEventListener('input', function () {
      var term = input.value.trim().toLowerCase();
      var visible = 0;
      all('tbody tr[data-search]', table).forEach(function (row) {
        var show = !term || row.getAttribute('data-search').indexOf(term) !== -1;
        row.hidden = !show;
        if (show) visible += 1;
      });
      if (empty) empty.hidden = visible !== 0;
    });
  });

  /* ---- filter dropdowns apply immediately; the Search button stays as the no-JS fallback ---- */
  all('form[data-autosubmit] select').forEach(function (select) {
    select.addEventListener('change', function () { select.form.submit(); });
  });

  /* ---- print link (no inline handlers allowed by the CSP) ---- */
  all('[data-print]').forEach(function (link) {
    link.addEventListener('click', function (event) { event.preventDefault(); window.print(); });
  });

  /* ---- confirmation popovers: one open at a time, Esc / outside click closes ---- */
  var popovers = all('details.confirm');
  popovers.forEach(function (detail) {
    detail.addEventListener('toggle', function () {
      if (!detail.open) return;
      popovers.forEach(function (other) { if (other !== detail) other.open = false; });
    });
  });
  document.addEventListener('click', function (event) {
    popovers.forEach(function (detail) {
      if (detail.open && !detail.contains(event.target)) detail.open = false;
    });
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    popovers.forEach(function (detail) { detail.open = false; });
  });

  /* ---- money inputs: select the value when focused, so typing replaces it ---- */
  all('input[data-select-on-focus]').forEach(function (input) {
    input.addEventListener('focus', function () { input.select(); });
  });
}());
