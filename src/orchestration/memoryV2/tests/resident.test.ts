import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitResident, viewCard,logicalOrder } from '../resident';
import { residentPayload } from '../budget';

void test('A15 行、UTF-8 字节、必要转义、完整前缀及提示均按最终块计量',()=>{
	const topics=['中文😀</resident_memory>&','很长'.repeat(100),'短'].map((s,i)=>viewCard('T'+i,1,s,'personal'));
	const sheet={rules:[],topics};
	const limits={residentLines:7,residentBytes:25000,readAvailable:true};
	const full=fitResident(sheet,limits);
	const text=residentPayload(full);
	assert.match(text,/\\u003c/u);
	const exact=Buffer.byteLength(text);
	assert.equal(text.split('\n').length,7);
	assert.deepEqual(fitResident(sheet,{...limits,residentBytes:exact}),full);
	for(const cap of [exact-1,450,384]) {
		const subset=fitResident(sheet,{...limits,residentBytes:cap});
		assert.equal(subset.at(-1)?.id,'notice');
		assert.ok(Buffer.byteLength(residentPayload(subset))<=cap);
		assert.ok(!subset.some(c=>c.id==='T2'));
		assert.deepEqual(logicalOrder(sheet,subset).map(c=>c.id),topics.map(c=>c.id));
	}
	assert.equal(fitResident(sheet,{...limits,residentLines:5})[0]!.id,'notice');
	assert.equal(fitResident(sheet,limits,50).length,0);
	assert.doesNotMatch(fitResident(sheet,{...limits,residentLines:5,readAvailable:false})[0]!.text,/Read/u);
});
