const fs = require('fs');
const c = fs.readFileSync('src/App.jsx', 'utf8');
console.log('Lines:', c.split('\n').length);
console.log('Has historyEvents:', c.includes('historyEvents'));
console.log('Has loadOlder:', c.includes('loadOlder'));
console.log('Has historyLoading:', c.includes('historyLoading'));
console.log('Has historyDone:', c.includes('historyDone'));
