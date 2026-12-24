import { Link } from '@tanstack/react-router'
import { UserIcon } from 'lucide-react'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { useSidebar } from '@/components/ui/sidebar'

export function ProfileMenuItem() {
  const { isMobile, setOpenMobile } = useSidebar()
  return (
    <DropdownMenuItem render={<Link to="/admin/profile" onClick={() => isMobile && setOpenMobile(false)} />}>
      <UserIcon />
      My profile
    </DropdownMenuItem>
  )
}
