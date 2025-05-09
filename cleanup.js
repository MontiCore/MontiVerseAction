const core = require('@actions/core');


const url = core.getState("cancelURL");
const token = core.getInput('access_token');

async function cleanup() {
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'PRIVATE-TOKEN': token,
        }
    });
    console.log(response);
}
cleanup();