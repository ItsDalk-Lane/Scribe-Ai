import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Tab, TabList, TabPanel, Tabs } from './Tabs';

void test('tabs expose labelled navigation, native attributes, selected state and panel content', () => {
	const html = renderToStaticMarkup(<Tabs defaultValue="a" orientation="vertical">
		<span id="group-name">Group</span><TabList aria-labelledby="group-name" className="custom-list">
			<Tab value="a" name="first" className={({ active }) => active ? 'chosen' : undefined}>A</Tab>
			<Tab value="b" disabled>B</Tab></TabList>
		<TabPanel value="a" id="first-panel">First</TabPanel><TabPanel value="b">Second</TabPanel>
	</Tabs>);
	for (const value of ['role="tablist"', 'aria-labelledby="group-name"', 'data-orientation="vertical"',
		'scribe-ui-tab-list custom-list', 'role="tab"', 'aria-selected="true"', 'aria-selected="false"',
		'data-disabled', 'scribe-ui-tab chosen', 'name="first"', 'role="tabpanel"', 'id="first-panel"', '>First<']) assert.ok(html.includes(value), value);
	assert.doesNotMatch(html, />Second<|\stitle=/u);
});
