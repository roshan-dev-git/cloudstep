import { useEffect, useState } from 'react'
import { useClock, useCloud } from './store'
import { go } from './ui'
import Home from './pages/Home'
import Ec2 from './pages/Ec2'
import Launch from './pages/Launch'
import S3 from './pages/S3'
import Vpc from './pages/Vpc'
import Iam from './pages/Iam'

const NAV = [['', 'Console Home'], ['ec2', 'EC2'], ['s3', 'S3'], ['vpc', 'VPC'], ['iam', 'IAM']]
const read = () => location.hash.replace(/^#\/?/, '').split('/')

export default function App() {
  useClock()
  const state = useCloud()
  const [path, setPath] = useState(read)
  const [menu, setMenu] = useState(false)
  useEffect(() => {
    const change = () => { setPath(read()); setMenu(false); scrollTo(0, 0) }
    addEventListener('hashchange', change)
    return () => removeEventListener('hashchange', change)
  }, [])
  const [page = '', arg] = path
  return (
    <>
      <div className="top">
        <button className="icon burger" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>☰</button>
        <button className="brand" onClick={() => go('')}>Cloudstep <small>SIMULATOR</small></button>
        <span className="region">Asia Pacific (Mumbai)</span>
      </div>
      <div className="layout">
        <nav className={menu ? 'open' : ''}>{NAV.map(([key, label]) => <a key={key} href={'#/' + key} className={page === key ? 'on' : ''}>{label}</a>)}<a href="classic/">Classic console (all services)</a></nav>
        <main>
          {page === 'ec2' ? (arg === 'launch' ? <Launch state={state} /> : <Ec2 state={state} />)
            : page === 's3' ? <S3 state={state} bucket={arg} />
            : page === 'vpc' ? <Vpc state={state} />
            : page === 'iam' ? <Iam state={state} />
            : <Home state={state} />}
        </main>
      </div>
      <footer>Practice simulator. Nothing here creates or charges real AWS resources.</footer>
    </>
  )
}
