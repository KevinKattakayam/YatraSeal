(() => {
  const form=document.getElementById('simForm'),grid=form?.querySelector('.form-grid');if(!grid)return;
  const runbar=document.createElement('div');runbar.className='sim-runbar';for(const name of ['scenarioId','seed']){const label=form.elements.namedItem(name)?.closest('label');if(label)runbar.append(label);}const actions=form.querySelector('.actions'),status=document.getElementById('simStatus');runbar.append(actions,status);grid.before(runbar);
  const details=document.createElement('details');details.className='sim-parameters';details.open=matchMedia('(min-width: 621px)').matches;const summary=document.createElement('summary');summary.textContent='Capacity, demand and disruption parameters';const fields=document.createElement('div');fields.className='sim-parameter-grid';for(const label of [...grid.querySelectorAll('label')])fields.append(label);details.append(summary,fields);grid.replaceWith(details);
})();
