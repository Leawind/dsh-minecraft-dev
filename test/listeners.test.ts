import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listeningPidFromLsof, listeningPidFromNetstat, listeningPidFromSs } from '../src/listeners.ts'

test('reading the PID listening on a port does not pick an established connection', () => {
	const output = [
		'Active Connections',
		'',
		'  Proto  Local Address          Foreign Address        State           PID',
		'  TCP    127.0.0.1:5115         0.0.0.0:0              LISTENING       5288',
		'  TCP    127.0.0.1:5115         127.0.0.1:62144        ESTABLISHED     5288',
		'  TCP    127.0.0.1:5116         0.0.0.0:0              LISTENING       61936',
	].join('\r\n')
	assert.equal(listeningPidFromNetstat(output, 5115), 5288)
	assert.equal(listeningPidFromNetstat(output, 5116), 61936)
	assert.equal(listeningPidFromNetstat(output, 5999), undefined)
})

test('ss reports the process for an IPv4 or IPv6 listener', () => {
	const output = [
		'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
		'LISTEN 0      50     127.0.0.1:5115    0.0.0.0:*         users:(("java",pid=5288,fd=101))',
		'LISTEN 0      50     [::]:5005         [::]:*            users:(("java",pid=78736,fd=9))',
		'ESTAB  0      0      127.0.0.1:5115    127.0.0.1:62144     users:(("java",pid=5288,fd=102))',
	].join('\n')
	assert.equal(listeningPidFromSs(output, 5115), 5288)
	assert.equal(listeningPidFromSs(output, 5005), 78736)
	assert.equal(listeningPidFromSs(output, 5999), undefined)
})

test('lsof -t answers one PID per line', () => {
	assert.equal(listeningPidFromLsof('5288\n61936\n'), 5288)
	assert.equal(listeningPidFromLsof('not-a-pid\n'), undefined)
})
