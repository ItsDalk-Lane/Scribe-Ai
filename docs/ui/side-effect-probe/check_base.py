def check(results):
    style_cases = {'select-default','select-cross','select-modalOnly','select-alignedOff'}
    lock_cases = {'select-default','select-cross','select-modalOnly','select-stylesOff',
                  'menu-default','menu-cross','sub-default','popover-modal'}
    blocked = lock_cases - {'select-modalOnly'}
    rule = '.base-ui-disable-scrollbar{scrollbar-width:none}.base-ui-disable-scrollbar::-webkit-scrollbar{display:none}'
    for name, data in results.items():
        target = int('-cross' in name)
        stages = data['stages']
        before = stages['before']
        assert stages['mounted'] == before, name
        for step, pair in stages.items():
            s = pair[target]
            assert pair[1-target] == before[1-target] and s['adopted'] == 0, (name,step)
            assert s['host'][1:] == [False,'auto','auto'], (name,step)
            styled = name in style_cases and step not in ('before','mounted')
            assert s['styles'] == ([['',rule]] if styled else []), (name,step)
            assert s['markedScrollbar'] == ('none' if styled else 'auto'), (name,step)
            if name.startswith(('overlap','shared','sameRoot')):
                continue
            opened = step in ('open','selected','subOpen','subClosed')
            assert (s['body'][1] == 'hidden') == (name in lock_cases and opened), (name,step)
            assert s['hostHit'] == (not opened or name not in blocked), (name,step)
            assert s['host'][0] == ('true' if name == 'popover-modal' and opened else None), (name,step)
            assert s['baseMarker'] == (opened and name != 'tabs-default'), (name,step)
            assert bool(s['guards']) == (opened and name != 'tabs-default'), (name,step)
            assert all(index in (0,-1) and hidden == 'true' and inside for index,hidden,inside in s['guards']), (name,step)
            if name not in lock_cases:
                assert s['html'] == before[target]['html'] and s['body'] == before[target]['body'], (name,step)
        assert len(data['mutations']) == int(name in style_cases), name
        if data['mutations']:
            assert data['mutations'] == [['other' if target else 'local','added','',rule]], name
    for mode in ('default','nonModal'):
        stages = results['overlap-'+mode]['stages']
        for step in ('firstOpen','bothOpen','firstUnmounted','unmounted'):
            s = stages[step][0]
            assert s['baseMarker'] == (step in ('firstOpen','bothOpen')), (mode,step)
            assert s['host'][0] is None
            assert s['hostHit'] == (mode == 'nonModal' or step == 'unmounted'), (mode,step)
            if mode == 'nonModal' or step == 'unmounted':
                assert s['body'][1] != 'hidden' and s['html'][1] != 'hidden', (mode,step)
        assert not stages['unmounted'][0]['guards']
    assert results['interaction-nonModal']['outsideInteraction']
    assert 'outside-press' in results['menu-nonModal']['outsideClose']
    assert 'outside-press' in results['subOutside-nonModal']['outsideClose']
    for name in ('shared-nonModal','sameRoot-nonModal'):
        data = results[name]
        assert data['stages']['firstUnmounted'][0]['baseMarker'] and not data['stages']['unmounted'][0]['baseMarker'], name
        assert data['focusRetainedClose']['closed'] and 'outside-press' in data['focusRetainedClose']['reasons'], name
    separate = results['overlap-nonModal']
    assert separate['focusRetainedClose'] == {'closed':False,'reasons':[]}
    assert separate['focusMovingClose']['closed'] and 'focus-out' in separate['focusMovingClose']['reasons']
